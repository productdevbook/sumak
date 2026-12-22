import type { ASTNode, ExpressionNode, ParamNode } from "../ast/nodes.ts"
import { ASTWalker } from "../ast/walker.ts"
import type { ResultPlan } from "../driver/result-plan.ts"
import { describeNew, statementInfoOf } from "../driver/statement.ts"
import type { StatementInfo } from "../driver/statement.ts"
import type { Printer } from "../printer/types.ts"
import { RowCountCodec } from "../schema/codec.ts"
import type { Codec } from "../schema/codec.ts"
import type { CompiledQuery } from "../types.ts"
import { statementKey } from "./statement-key.ts"
import type { StatementKey } from "./statement-key.ts"

const MOST_TEMPLATES = 500
const MOST_SEEN = 1000
const LONGEST_SQL = 16_384

/** Where a bound parameter comes from: a parameter of the statement, or a value its key holds. */
interface Slot {
  /** The place among the parameters of the key; -1 for `value`. */
  readonly at: number
  readonly value: unknown
  readonly codec: Codec | undefined
  readonly column: string | undefined
}

interface Template {
  readonly sql: string
  readonly slots: readonly Slot[]
  readonly paramTypes: CompiledQuery["paramTypes"]
  readonly info: StatementInfo
  plan?: ResultPlan
}

/** What a compile reports next to its result: the parameter behind each bound value. */
export interface BoundParams {
  nodes?: readonly ParamNode[]
}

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

function templateOf(
  query: CompiledQuery,
  bound: readonly ParamNode[] | undefined,
  params: readonly ParamNode[],
): Template | undefined {
  const info = statementInfoOf(query)
  const places = placesOf(params)
  if (
    info === undefined ||
    places === undefined ||
    bound === undefined ||
    bound.length !== query.params.length ||
    query.sql.length > LONGEST_SQL
  ) {
    return undefined
  }
  const slots: Slot[] = []
  for (const { index, value, codec, column } of bound) {
    if (index === 0) {
      // The number of a LIMIT or an OFFSET, which the key holds. Any other value made on the way to
      // the printer may come from a parameter.
      if (!(codec instanceof RowCountCodec)) return undefined
      slots.push({ at: -1, value, codec, column })
      continue
    }
    const at = places.get(index)
    if (at === undefined || !Object.is(params[at]!.value, value)) return undefined
    slots.push({ at, value: undefined, codec, column })
  }
  return { sql: query.sql, slots, paramTypes: query.paramTypes?.slice(), info: info.withoutNode() }
}

/**
 * The texts of the statements an instance has compiled more than once, by their structure. A
 * statement whose key is known is not lowered and printed again: its parameters are converted
 * as the printer converts them, by the same codecs and in the same order.
 */
export class StatementCache {
  readonly #newPrinter: () => Printer
  readonly #seen = new Set<string>()
  /** `null` for a statement whose text cannot be used again. */
  readonly #templates = new Map<string, Template | null>()
  #coerce: Printer["coerceParam"] | undefined
  readonly #filled = new WeakMap<ASTNode, Template>()

  constructor(newPrinter: () => Printer) {
    this.#newPrinter = newPrinter
  }

  /** What `compile(node)` returns, for statements that no hook, rule or plugin sees. */
  compile(
    node: ASTNode,
    compile: (node: ASTNode, bound?: BoundParams) => CompiledQuery,
  ): CompiledQuery {
    const key = statementKey(node)
    if (key === undefined) return compile(node)
    const template = this.#templates.get(key.text)
    if (template === null) return compile(node)
    if (template !== undefined) {
      this.#filled.set(node, template)
      return this.#fill(template, key.params)
    }
    if (this.#seen.has(key.text)) return this.#learn(key, node, compile)
    if (this.#seen.size >= MOST_SEEN) this.#seen.clear()
    this.#seen.add(key.text)
    return compile(node)
  }

  /** The result plan of `node`, made once for all statements that share its text. */
  planOf(node: ASTNode, build: () => ResultPlan): ResultPlan {
    const template = this.#filled.get(node)
    return template === undefined ? build() : (template.plan ??= build())
  }

  #learn(
    key: StatementKey,
    node: ASTNode,
    compile: (node: ASTNode, bound?: BoundParams) => CompiledQuery,
  ): CompiledQuery {
    const numbered = new Numbered().visitNode(node)
    const again = statementKey(numbered)
    const bound: BoundParams = {}
    const query = compile(numbered, bound)
    const template =
      again?.text === key.text ? templateOf(query, bound.nodes, again.params) : undefined
    this.#seen.delete(key.text)
    if (this.#templates.size >= MOST_TEMPLATES) {
      const [oldest] = this.#templates.keys()
      this.#templates.delete(oldest!)
    }
    this.#templates.set(key.text, template ?? null)
    return query
  }

  #fill(template: Template, given: readonly ParamNode[]): CompiledQuery {
    const { sql, slots, paramTypes, info } = template
    const coerce = (this.#coerce ??= this.#newPrinter().coerceParam)
    const params: unknown[] = []
    for (const slot of slots) {
      const value = slot.at === -1 ? slot.value : given[slot.at]!.value
      params.push(coerce(value, params.length + 1, slot.codec, slot.column))
    }
    return describeNew(
      paramTypes === undefined ? { sql, params } : { sql, params, paramTypes: paramTypes.slice() },
      info,
    )
  }
}
