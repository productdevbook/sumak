import type { ASTNode, ExpressionNode, ParamNode } from "../ast/nodes.ts"
import { ASTWalker } from "../ast/walker.ts"
import { describeNew, statementInfoOf } from "../driver/statement.ts"
import type { StatementInfo } from "../driver/statement.ts"
import { ContextValue } from "../plugin/late-bound.ts"
import type { Binding } from "../plugin/late-bound.ts"
import type { PluginManager } from "../plugin/plugin-manager.ts"
import type { Printer } from "../printer/types.ts"
import { RowCountCodec } from "../schema/codec.ts"
import type { Codec } from "../schema/codec.ts"
import type { CompiledQuery } from "../types.ts"
import type { Draft } from "./draft.ts"
import { KeyWriter, kindOf } from "./statement-key.ts"

const MOST_TEMPLATES = 500
const MOST_SEEN = 1000
/** Statements of one hash that are kept; more of them have codecs made for each call. */
const MOST_ALIKE = 4
const LONGEST_SQL = 16_384

/** Where a bound parameter comes from: a parameter of the statement, or a value its key holds. */
interface Slot {
  /** The place among the parameters of the key; -1 for `value`. */
  readonly at: number
  readonly value: unknown
  /** The place among the values of the request; -1 for one that is not. */
  readonly late: number
  readonly codec: Codec | undefined
  readonly column: string | undefined
}

/** A value a plugin takes from the request of each call, and the kind the text was made for. */
interface FromContext {
  readonly value: ContextValue
  readonly kind: number
}

interface Template {
  readonly sql: string
  readonly slots: readonly Slot[]
  readonly late: readonly FromContext[]
  readonly paramTypes: CompiledQuery["paramTypes"]
  readonly info: StatementInfo
}

interface Entry {
  readonly tokens: readonly unknown[]
  /** `null` for a statement whose text cannot be used again. */
  readonly template: Template | null
}

/** What a compile reports next to its result: the parameter behind each bound value. */
export interface BoundParams {
  nodes?: readonly ParamNode[]
  /** Has every plugin give a `ContextValue` for a value of the request. */
  readonly binding?: Binding
}

type Compile = (node: ASTNode, bound?: BoundParams) => CompiledQuery

/** Gives every parameter an object and a position of its own. */
class Numbered extends ASTWalker {
  #count = 0

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    return expr.type === "param" ? { ...expr, index: ++this.#count } : super.visitExpression(expr)
  }
}

/** The place in `params` of each number `Numbered` gave; `undefined` when one is missing. */
function placesOf(params: readonly ParamNode[]): ReadonlyMap<number, number> | undefined {
  const places = new Map<number, number>()
  for (const [i, { index }] of params.entries()) {
    if (index < 1 || places.has(index)) return undefined
    places.set(index, i)
  }
  return places
}

function slotsOf(
  bound: readonly ParamNode[] | undefined,
  params: readonly ParamNode[],
  late: ContextValue[],
): readonly Slot[] | undefined {
  const places = placesOf(params)
  if (places === undefined || bound === undefined) return undefined
  const slots: Slot[] = []
  for (const { index, value, codec, column } of bound) {
    if (index === 0 && value instanceof ContextValue) {
      if (!late.includes(value)) late.push(value)
      slots.push({ at: -1, value: undefined, late: late.indexOf(value), codec, column })
      continue
    }
    if (index === 0) {
      // The number of a LIMIT or an OFFSET, which the key holds. Any other value made on the way to
      // the printer may come from a parameter.
      if (!(codec instanceof RowCountCodec)) return undefined
      slots.push({ at: -1, value, late: -1, codec, column })
      continue
    }
    const at = places.get(index)
    if (at === undefined || !Object.is(params[at]!.value, value)) return undefined
    slots.push({ at, value: undefined, late: -1, codec, column })
  }
  return slots
}

const NO_VALUES: readonly unknown[] = []

/**
 * The values of the request behind `context`; `undefined` when one is missing, throws, or is of
 * another kind than the text was made for. The statement is then compiled in full, which refuses it
 * or not as it does the first time.
 */
function lateValues({ late }: Template, context: unknown): readonly unknown[] | undefined {
  if (late.length === 0) return NO_VALUES
  const values: unknown[] = []
  try {
    for (const { value, kind } of late) {
      const given = value.from(context)
      if (kind === 0 || kindOf(given) !== kind) return undefined
      values.push(given)
    }
  } catch {
    return undefined
  }
  return values
}

/** Whether a driver gets the same from two bound values. */
function sameBound(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime()
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) return false
  return a.length === b.length && a.every((byte, i) => byte === b[i])
}

const key = /* @__PURE__ */ new KeyWriter()

/**
 * The texts of the statements an instance has compiled more than once, by their structure. A
 * statement whose key is known is not lowered and printed again: its parameters are converted
 * as the printer converts them, by the same codecs and in the same order.
 *
 * @internal
 */
export class StatementCache {
  readonly #newPrinter: () => Printer
  /** The hashes of statements met once. */
  readonly #seen = new Set<number>()
  readonly #entries = new Map<number, Entry[]>()
  #size = 0
  #coerce: Printer["coerceParam"] | undefined
  /** Whose rewriting is in the texts: they are no other instance's. */
  readonly owner: PluginManager

  constructor(newPrinter: () => Printer, owner: PluginManager) {
    this.#newPrinter = newPrinter
    this.owner = owner
  }

  /**
   * What `compile(draft.node)` returns, for statements that no hook, rule or plugin sees but the
   * plugins that declare it. `context` is that of this call.
   */
  compile(draft: Draft, compile: Compile, context: unknown): CompiledQuery {
    if (!key.write(draft.raw, draft.alias)) return compile(draft.node)
    const { hash } = key
    const params = key.take()
    const alike = this.#entries.get(hash)
    if (alike !== undefined) {
      for (const { tokens, template } of alike) {
        if (key.is(tokens)) {
          const late = template === null ? undefined : lateValues(template, context)
          return late === undefined ? compile(draft.node) : this.#fill(template!, params, late)
        }
      }
      if (alike.length >= MOST_ALIKE) return compile(draft.node)
    }
    if (!this.#seen.has(hash)) {
      if (this.#seen.size >= MOST_SEEN) this.#seen.clear()
      this.#seen.add(hash)
      return compile(draft.node)
    }
    this.#seen.delete(hash)
    const tokens = key.tokens()
    const first: BoundParams = {}
    const query = compile(draft.node, first)
    const template = this.#learn(tokens, draft, params, query, first.nodes, compile)
    this.#keep(hash, { tokens, template })
    return query
  }

  #keep(hash: number, entry: Entry): void {
    if (this.#size >= MOST_TEMPLATES) {
      const [oldest] = this.#entries
      this.#entries.delete(oldest![0])
      this.#size -= oldest![1].length
    }
    const alike = this.#entries.get(hash)
    if (alike === undefined) this.#entries.set(hash, [entry])
    else alike.push(entry)
    this.#size++
  }

  /**
   * The template of a statement that compiled to `query`, from a copy whose parameters can be told
   * apart; `null` unless filling it gives `query` again.
   */
  #learn(
    tokens: readonly unknown[],
    draft: Draft,
    params: readonly ParamNode[],
    query: CompiledQuery,
    nodes: readonly ParamNode[] | undefined,
    compile: Compile,
  ): Template | null {
    const info = statementInfoOf(query)
    if (info === undefined || query.sql.length > LONGEST_SQL) return null
    const numbered = new Numbered().visitNode(draft.raw)
    if (!key.write(numbered, draft.alias) || !key.is(tokens)) return null
    const places = key.take()
    const binding: Binding = { perCall: false, template: true }
    const bound: BoundParams = { binding }
    const { sql } = compile(draft.finished(numbered), bound)
    const sources: ContextValue[] = []
    const slots = slotsOf(bound.nodes, places, sources)
    if (binding.perCall || sql !== query.sql) return null
    if (slots?.length !== query.params.length) return null
    // What the plugins read for `query`: asking them again could give another value.
    const values = sources.map((_, late) => nodes?.[slots.findIndex((s) => s.late === late)]?.value)
    const template: Template = {
      sql,
      slots,
      late: sources.map((value, i) => ({ value, kind: kindOf(values[i]) })),
      paramTypes: query.paramTypes?.slice(),
      info: info.withoutNode(),
    }
    const filled = this.#fill(template, params, values)
    return filled.params.every((value, i) => sameBound(value, query.params[i])) ? template : null
  }

  #fill(
    template: Template,
    given: readonly ParamNode[],
    values: readonly unknown[],
  ): CompiledQuery {
    const { sql, slots, paramTypes, info } = template
    const coerce = (this.#coerce ??= this.#newPrinter().coerceParam)
    const params: unknown[] = []
    for (const slot of slots) {
      const { at, late } = slot
      const value = at !== -1 ? given[at]!.value : late !== -1 ? values[late] : slot.value
      params.push(coerce(value, params.length + 1, slot.codec, slot.column))
    }
    return describeNew(
      paramTypes === undefined ? { sql, params } : { sql, params, paramTypes: paramTypes.slice() },
      info,
    )
  }
}
