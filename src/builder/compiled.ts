import type { ASTNode } from "../ast/nodes.ts"
import type { OneOptions, RunOptions } from "../driver/execute.ts"
import { MissingDriverError } from "../driver/execute.ts"
import { describeStatement, statementInfoOf, statementNameOf } from "../driver/statement.ts"
import { LateValue } from "../plugin/late-bound.ts"
import type { Binding, CompileFn } from "../plugin/late-bound.ts"
import type { Printer } from "../printer/types.ts"
import type { Codec } from "../schema/codec.ts"
import type { CompiledQuery } from "../types.ts"

/**
 * A placeholder marker in the AST.
 * Used by compiled queries to mark positions where runtime values will be injected.
 *
 * ```ts
 * const findUser = db
 *   .selectFrom("users")
 *   .select("id", "name")
 *   .where(({ users }) => users.id.eq(placeholder("userId")))
 *   .toCompiled<{ userId: number }>()
 *
 * // At run time there is no AST walk: the call only fills the parameters.
 * findUser({ userId: 42 })
 * // { sql: 'SELECT "id", "name" FROM "users" WHERE ("id" = $1)', params: [42] }
 * ```
 */
export interface PlaceholderNode {
  type: "param"
  index: number
  value: PlaceholderMarker
}

const PLACEHOLDER_BRAND: unique symbol = Symbol.for("sumak.placeholder") as any

export interface PlaceholderMarker {
  readonly [PLACEHOLDER_BRAND]: true
  readonly name: string
}

/**
 * Create a named placeholder for compiled queries.
 *
 * ```ts
 * import { placeholder } from "sumak"
 *
 * const q = db
 *   .selectFrom("users")
 *   .select("id")
 *   .where(({ users }) => users.id.eq(placeholder("id")))
 *   .toCompiled<{ id: number }>()
 *
 * q({ id: 1 }) // { sql: 'SELECT "id" FROM "users" WHERE ("id" = $1)', params: [1] }
 * q({ id: 99 }) // the same SQL, params: [99]
 * ```
 */
export function placeholder(name: string): PlaceholderMarker {
  return { [PLACEHOLDER_BRAND]: true as const, name }
}

export function isPlaceholder(value: unknown): value is PlaceholderMarker {
  return (
    typeof value === "object" &&
    value !== null &&
    PLACEHOLDER_BRAND in value &&
    (value as any)[PLACEHOLDER_BRAND] === true
  )
}

/**
 * A compiled query: pre-baked SQL with placeholder slots.
 * Call it with a params object to fill the slots — no AST traversal at runtime.
 *
 * This is partial evaluation: the SQL string is computed once at setup time,
 * and only parameter values are substituted at call time.
 */
export interface CompiledQueryFn<P extends Record<string, unknown>, Row = unknown> {
  (params: P): CompiledQuery
  /** The pre-baked SQL string (for inspection/debugging); compiled when read if it depends on the request. */
  readonly sql: string
  /** The original AST node (for further optimization). */
  readonly node: ASTNode
  /**
   * The name this query is prepared under on the server, when the driver keeps prepared
   * statements: a hash of `sql`, so the same text has the same name in every process. With
   * `sqlComments` a labelled query is sent under the name of its commented text.
   */
  readonly statementName: string
  /**
   * Run the query and return every row.
   *
   * Present only when the builder was constructed from a `sumak()` instance
   * with a driver — `compileQuery()` on a bare AST has nothing to run against.
   */
  many(params: P, options?: RunOptions): Promise<Row[]>
  /** Run the query and return the one row, or throw if that is not what came back. */
  one(params: P, options?: OneOptions): Promise<Row>
  /** Run the query and return the first row, or null. */
  first(params: P, options?: RunOptions): Promise<Row | null>
  /** Run the query for its effect and return the number of rows it touched. */
  run(params: P, options?: RunOptions): Promise<number>
}

interface SlotCodec {
  readonly codec?: Codec | undefined
  readonly column?: string | undefined
}

type Slot =
  | ({ readonly index: number; readonly name: string; readonly late?: undefined } & SlotCodec)
  | ({ readonly index: number; readonly late: LateValue } & SlotCodec)

interface Prepared<P> {
  readonly sql: string
  readonly fill: (params: P) => CompiledQuery
}

function slotsOf(params: readonly unknown[]): { slots: Slot[]; baseParams: unknown[] } {
  const slots: Slot[] = []
  const baseParams = params.map((p, index) => {
    if (isPlaceholder(p)) {
      const { codec, column } = p as PlaceholderMarker & SlotCodec
      slots.push({ index, name: p.name, codec, column })
    } else if (p instanceof LateValue)
      slots.push({ index, late: p, codec: p.codec, column: p.column })
    else return p
    return undefined
  })
  return { slots, baseParams }
}

/**
 * Compile an AST node into a reusable query function.
 *
 * Walks the AST once, generates SQL, and records the positions of
 * placeholder params. Subsequent calls only substitute values: the ones passed in, and the ones a
 * plugin binds late (a tenant id read from the request). When a plugin's predicate itself depends
 * on the request, every call compiles again instead.
 */
export function compileQuery<P extends Record<string, unknown>, Row = unknown>(
  node: ASTNode,
  printer: Printer,
  compileFn?: CompileFn,
  runners?: (
    bind: (params: P) => CompiledQuery,
    statementName: string | undefined,
  ) => CompiledRunners<P, Row>,
): CompiledQueryFn<P, Row> {
  // Values reaching a placeholder never passed the printer, so the conversion
  // it does on the way past has to happen here — a `bigint` handed to `pg` raw
  // is rejected by the driver.
  const coerce = printer.coerceParam
  const compile = (binding: Binding): Prepared<P> => {
    // Use full pipeline if available, otherwise just printer
    const compiled = compileFn ? compileFn(node, binding) : printer.print(node)
    const { slots, baseParams } = slotsOf(compiled.params)
    const fill = bind<P>(compiled.sql, slots, baseParams, coerce)
    const { paramTypes } = compiled
    const info = statementInfoOf(compiled)
    if (paramTypes === undefined && info === undefined) return { sql: compiled.sql, fill }
    return {
      sql: compiled.sql,
      fill: (params) => {
        const { sql, params: filled } = fill(params)
        const query =
          paramTypes === undefined ? { sql, params: filled } : { sql, params: filled, paramTypes }
        return describeStatement(query, info)
      },
    }
  }

  const binding: Binding = { perCall: false }
  let prepared: Prepared<P> | undefined
  try {
    prepared = compile(binding)
  } catch (error) {
    // A statement compiled per call may be built where no request is running yet.
    if (!binding.perCall) throw error
  }
  const once = binding.perCall ? undefined : prepared
  const now = (): Prepared<P> => once ?? compile({ perCall: false })
  const fn = (once?.fill ?? ((params: P) => now().fill(params))) as unknown as CompiledQueryFn<
    P,
    Row
  >

  // A compiled query's SQL text never changes, which is exactly the condition
  // a server-side prepared statement needs. Drivers that cannot keep prepared
  // statements ignore the name.
  const statementName = once && statementNameOf(once.sql)

  Object.defineProperty(
    fn,
    "sql",
    once ? { value: once.sql, writable: false } : { get: () => now().sql },
  )
  Object.defineProperty(fn, "node", { value: node, writable: false })
  Object.defineProperty(
    fn,
    "statementName",
    once ? { value: statementName, writable: false } : { get: () => statementNameOf(now().sql) },
  )

  // Execution is attached rather than built in, because `compileQuery` is also
  // callable on a bare AST with no instance behind it. Without a driver the
  // methods are present and say so, which reads better than being absent.
  // Rejects rather than throwing: these are declared to return a promise, and
  // a caller who only awaits should not have to also wrap the call.
  const missing = () => Promise.reject(new MissingDriverError())
  const run = runners?.(
    (params) => (fn as unknown as (p: P) => CompiledQuery)(params),
    statementName,
  )
  Object.defineProperty(fn, "many", { value: run?.many ?? missing })
  Object.defineProperty(fn, "one", { value: run?.one ?? missing })
  Object.defineProperty(fn, "first", { value: run?.first ?? missing })
  Object.defineProperty(fn, "run", { value: run?.run ?? missing })

  return fn
}

/**
 * How a compiled query reaches the driver.
 *
 * Supplied by the builder that owns the instance; `compileQuery` itself has no
 * way to know one.
 */
export interface CompiledRunners<P extends Record<string, unknown>, Row> {
  many(params: P, options?: RunOptions): Promise<Row[]>
  one(params: P, options?: OneOptions): Promise<Row>
  first(params: P, options?: RunOptions): Promise<Row | null>
  run(params: P, options?: RunOptions): Promise<number>
}

/**
 * Build the function that fills the placeholders.
 *
 * Fixed shapes for the arities that cover almost every query: an array literal
 * is the cheapest thing that produces a fresh array, and a query executed in a
 * request loop runs this and nothing else.
 */
function bind<P extends Record<string, unknown>>(
  sql: string,
  slots: Slot[],
  baseParams: unknown[],
  coerce: (value: unknown, position: number, codec?: Codec, column?: string) => unknown,
): (params: P) => CompiledQuery {
  if (slots.length === 0) {
    return function execute(): CompiledQuery {
      return { sql, params: baseParams }
    }
  }

  const names = slots.flatMap((slot) => (slot.late ? [] : [slot.name]))
  if (names.length === baseParams.length) {
    const [a, b, c, d] = names
    const [sa, sb, sc, sd] = slots
    switch (names.length) {
      case 1:
        return function execute(params: P): CompiledQuery {
          return { sql, params: [coerce(params[a as string], 1, sa?.codec, sa?.column)] }
        }
      case 2:
        return function execute(params: P): CompiledQuery {
          return {
            sql,
            params: [
              coerce(params[a as string], 1, sa?.codec, sa?.column),
              coerce(params[b as string], 2, sb?.codec, sb?.column),
            ],
          }
        }
      case 3:
        return function execute(params: P): CompiledQuery {
          return {
            sql,
            params: [
              coerce(params[a as string], 1, sa?.codec, sa?.column),
              coerce(params[b as string], 2, sb?.codec, sb?.column),
              coerce(params[c as string], 3, sc?.codec, sc?.column),
            ],
          }
        }
      case 4:
        return function execute(params: P): CompiledQuery {
          return {
            sql,
            params: [
              coerce(params[a as string], 1, sa?.codec, sa?.column),
              coerce(params[b as string], 2, sb?.codec, sb?.column),
              coerce(params[c as string], 3, sc?.codec, sc?.column),
              coerce(params[d as string], 4, sd?.codec, sd?.column),
            ],
          }
        }
      default:
        return function execute(params: P): CompiledQuery {
          const filled: unknown[] = []
          for (const slot of slots) {
            filled.push(
              coerce(
                params[(slot as { name: string }).name],
                filled.length + 1,
                slot.codec,
                slot.column,
              ),
            )
          }
          return { sql, params: filled }
        }
    }
  }

  return function execute(params: P): CompiledQuery {
    const filled = baseParams.slice()
    for (const slot of slots) {
      filled[slot.index] = coerce(
        slot.late ? slot.late.read() : params[slot.name],
        slot.index + 1,
        slot.codec,
        slot.column,
      )
    }
    return { sql, params: filled }
  }
}

/**
 * Collect all placeholder names from an AST node.
 * Useful for type inference and validation.
 */
export function collectPlaceholders(node: ASTNode): string[] {
  const names: string[] = []
  walkForPlaceholders(node, names)
  return [...new Set(names)]
}

function walkForPlaceholders(node: unknown, names: string[]): void {
  if (node === null || node === undefined || typeof node !== "object") return

  if (isPlaceholder(node)) {
    names.push(node.name)
    return
  }

  // Check if it's a param node with a placeholder value
  const n = node as Record<string, unknown>
  if (n.type === "param" && isPlaceholder(n.value)) {
    names.push((n.value as PlaceholderMarker).name)
    return
  }

  // Recurse into arrays and objects
  if (Array.isArray(node)) {
    for (const item of node) walkForPlaceholders(item, names)
    return
  }

  for (const value of Object.values(n)) {
    walkForPlaceholders(value, names)
  }
}
