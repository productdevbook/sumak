import type {
  BatchStatement,
  Driver,
  DriverCallOptions,
  ExecuteResult,
  Row,
} from "../driver/types.ts"
import { withSignal } from "../driver/types.ts"
import { InvalidParameterError, ResultDecodeError } from "../errors.ts"
import { ready } from "./ready.ts"
import { isSafe, smallAsNumber, written } from "./sqlite-values.ts"

/** What sumak reads of a `D1Result`. */
export interface D1QueryResult {
  readonly results?: unknown[]
  readonly meta: { readonly changes?: number; readonly last_row_id?: number }
}

/** What sumak calls on a `D1PreparedStatement`. */
export interface D1Statement {
  bind(...values: unknown[]): D1Statement
  all(): Promise<D1QueryResult>
  run(): Promise<D1QueryResult>
}

/** What sumak calls on a `D1Database` binding, or on the session of its `withSession()`. */
export interface D1Binding {
  prepare(sql: string): D1Statement
  batch(statements: D1Statement[]): Promise<D1QueryResult[]>
}

type Hints = DriverCallOptions["hints"]

/** D1 takes no `bigint`, and a number past 2^53 would be another value. */
const wireOf = (value: unknown, position: number): unknown => {
  if (typeof value !== "bigint") return value
  if (isSafe(value)) return Number(value)
  throw new InvalidParameterError({
    position,
    message: `parameter ${position} is an integer past 2^53, which D1 cannot take; store it as text`,
  })
}

/** A blob arrives as the list of its bytes. */
const bytesOf = (value: unknown): unknown =>
  Array.isArray(value) || value instanceof ArrayBuffer
    ? new Uint8Array(value as number[] | ArrayBuffer)
    : value

/** An integer past 2^53 that a 64-bit column can hold. */
const isRounded = (value: unknown): boolean =>
  Number.isInteger(value) && !Number.isSafeInteger(value) && Math.abs(value as number) <= 2 ** 63

function rowOf(given: Row, hints: Hints): Row {
  const row: Row = {}
  for (const [column, value] of Object.entries(given)) {
    if (hints?.bigint === true && isRounded(value)) {
      throw new ResultDecodeError({
        codec: "bigint",
        reason: "D1 rounds an integer past 2^53, so its value is not known; store it as text",
        column,
      })
    }
    row[column] = bytesOf(value)
  }
  return smallAsNumber(row)
}

const rowsOf = ({ results = [] }: D1QueryResult, hints: Hints): Row[] =>
  (results as Row[]).map((row) => rowOf(row, hints))

function resultOf(sql: string, { meta }: D1QueryResult): ExecuteResult {
  const { changes = 0, last_row_id: id } = meta
  // An id past 2^53 arrives rounded: it would name another row.
  return written(sql, changes, Number.isSafeInteger(id) ? id : undefined)
}

/**
 * Adapt a Cloudflare D1 binding to sumak's {@link Driver}.
 *
 * ```ts
 * import { sumak } from "sumak"
 * import { d1Driver } from "sumak/drivers/d1"
 * import type { D1Binding } from "sumak/drivers/d1"
 * import { sqliteDialect } from "sumak/sqlite"
 *
 * export default {
 *   async fetch(_request: Request, env: { DB: D1Binding }): Promise<Response> {
 *     const db = sumak({ dialect: sqliteDialect(), driver: d1Driver(env.DB), schema })
 *     return Response.json(await db.selectFrom("users").select("id", "name").many())
 *   },
 * }
 * ```
 *
 * D1 has no transaction that stays open between calls, so `db.transaction()` and
 * `db.startTransaction()` throw `UnsupportedDriverFeatureError`. `db.batch()` is what is atomic:
 * its statements are sent together, and all of them take effect or none does. `db.insertMany()` and
 * `db.copyInto()` send their statements as one batch.
 *
 * A statement binds at most 100 parameters; one with more is refused when it is compiled. Integers
 * are exact up to 2^53: a `bigint` parameter past it throws `InvalidParameterError`, and a result
 * with a `bigint()` column throws `ResultDecodeError` when any number in it is an integer past
 * 2^53. D1 has already run the statement by then. `affected` is D1's own count, which includes the
 * rows that triggers and cascades wrote. `timeoutMs`, `.stream()` and `db.connection()`
 * are refused. When a signal fires the call rejects at once, and what was already sent still runs.
 */
export function d1Driver(db: D1Binding): Driver {
  const prepare = ({ sql, params }: Pick<BatchStatement, "sql" | "params">): D1Statement =>
    db.prepare(sql).bind(...params.map((value, i) => wireOf(value, i + 1)))

  return {
    name: "d1Driver",
    capabilities: {
      dialect: "sqlite",
      transactions: "batch",
      savepoints: false,
      isolation: [],
      stream: false,
      cancel: "none",
      namedStatements: false,
      settings: false,
      copy: false,
      maxParameters: 100,
      integers: "safe",
    },
    async query(sql, params, options) {
      await ready(options?.signal, undefined)
      const sent = prepare({ sql, params }).all()
      return rowsOf(await withSignal(options?.signal, sent), options?.hints)
    },
    async execute(sql, params, options) {
      await ready(options?.signal, undefined)
      return resultOf(sql, await withSignal(options?.signal, prepare({ sql, params }).run()))
    },
    async batch(statements, options) {
      await ready(options?.signal, undefined)
      const results = await withSignal(options?.signal, db.batch(statements.map(prepare)))
      return results.map((result, i) => {
        const { sql, returnsRows, hints } = statements[i]!
        return returnsRows ? rowsOf(result, hints) : resultOf(sql, result)
      })
    },
  }
}
