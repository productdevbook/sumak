import { DIALECTS } from "./state.ts"
import type { PlaygroundState } from "./state.ts"

export type RunResult =
  | { readonly ok: true; readonly sql: string; readonly params: string }
  | { readonly ok: false; readonly error: string }

/** What the code of a visitor can import, by specifier. */
export type Modules = Readonly<Record<string, object>>

type Require = (name: string) => unknown

const NOT_A_QUERY =
  'The last statement must be a query, such as db.selectFrom("users").select("id").toSQL().'

/** Runs a CommonJS module and gives the value of its last expression statement. */
function runModule(code: string, require: Require, exports: object, db?: unknown): unknown {
  const body = `return eval(${JSON.stringify(code)})`
  return new Function("require", "exports", "db", body)(require, exports, db)
}

export function printParams(params: readonly unknown[]): string {
  const print = (value: unknown): string => {
    if (typeof value === "bigint") return `${value}n`
    if (value instanceof Uint8Array) return `Uint8Array [${value.join(",")}]`
    return JSON.stringify(value) ?? String(value)
  }
  return `[${params.map(print).join(",")}]`
}

function toStatement(value: unknown): { sql: string; params: readonly unknown[] } {
  const query = value as { toSQL?: unknown } | null | undefined
  const printed = typeof query?.toSQL === "function" ? query.toSQL() : value
  const { sql, params } = (printed ?? {}) as { sql?: unknown; params?: unknown }
  if (typeof sql !== "string" || !Array.isArray(params)) throw new TypeError(NOT_A_QUERY)
  return { sql, params }
}

/** Runs the two compiled editors and prints the query for the dialect. */
export function evaluate(state: PlaygroundState, modules: Modules): RunResult {
  try {
    const dialect = DIALECTS[state.dialect]
    const available: Record<string, object> = { ...modules }
    const require: Require = (name) => {
      if (Object.hasOwn(available, name)) return available[name]
      const names = Object.keys(available).join(", ")
      throw new Error(`The playground has no module "${name}". It has ${names}.`)
    }
    const exports: { schema?: unknown } = {}
    runModule(state.schema, require, exports)
    if (exports.schema === undefined) throw new Error("The schema must be exported as `schema`.")
    available["./schema"] = exports
    const { sumak } = require("sumak") as { sumak(config: object): unknown }
    const factories = require(dialect.module) as Record<string, (options?: object) => unknown>
    const db = sumak({
      dialect: factories[dialect.factory]!(dialect.options),
      schema: exports.schema,
    })
    const { sql, params } = toStatement(runModule(state.query, require, {}, db))
    return { ok: true, sql, params: printParams(params) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? String(error) : `Threw ${String(error)}` }
  }
}
