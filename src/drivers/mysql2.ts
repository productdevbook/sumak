import { insertIdOf, isInsertStatement } from "../driver/insert-id.ts"
import { lease } from "../driver/lease.ts"
import type { Lease } from "../driver/lease.ts"
import { attachRollbackError, beginStatements } from "../driver/transaction.ts"
import type {
  Driver,
  DriverCallOptions,
  DriverPinOptions,
  DriverTransactionOptions,
  ExecuteResult,
  Row,
} from "../driver/types.ts"
import { AbortError, withSignal } from "../driver/types.ts"
import { parseJsonText } from "../utils/json-text.ts"

/**
 * Narrow slice of `mysql2`'s promise pool surface. The real package
 * exports `Pool` / `PoolConnection` with many additional methods; sumak
 * only needs `query` + the connection lifecycle. Shaping the dependency
 * this way lets callers pass in a real `mysql2.Pool` without a peer
 * import and lets tests hand in a mock with the same three methods.
 */
export interface Mysql2Queryable {
  query(
    sql: string | Mysql2QueryOptions,
    values?: unknown[],
  ): Promise<[Record<string, unknown>[] | Mysql2OkPacket, unknown]>
}

/** The per-query options form of `query()`. */
export interface Mysql2QueryOptions {
  sql: string
  values?: unknown[]
  timezone?: string
  supportBigNumbers?: boolean
  jsonStrings?: boolean
}

/**
 * mysql2 returns a `ResultSetHeader`-like OK packet on non-SELECT
 * statements and an array of row objects on SELECT. We destructure at
 * runtime because the shape depends on the statement type.
 */
export interface Mysql2OkPacket {
  affectedRows: number
  insertId?: number | bigint | string
}

export interface Mysql2Pool extends Mysql2Queryable {
  getConnection(): Promise<Mysql2Connection>
}

/**
 * A connection checked out of the pool. `destroy()` closes it instead of handing it back, for a
 * connection whose transaction state is unknown.
 */
export interface Mysql2Connection extends Mysql2Queryable {
  release(): void
  destroy(): void
}

const MYSQL_TYPE_JSON = 245

function parseJsonExcept(rows: Row[], fields: unknown, text: readonly string[]): Row[] {
  if (!Array.isArray(fields)) return rows
  const parsed = (fields as { name: string; columnType?: number; extendedFormat?: string }[])
    .filter((f) => f.extendedFormat === "json" || f.columnType === MYSQL_TYPE_JSON)
    .map((f) => f.name)
    .filter((name) => !text.includes(name))
  for (const row of rows) {
    for (const name of parsed) {
      const value = row[name]
      if (typeof value === "string") row[name] = parseJsonText(value)
    }
  }
  return rows
}

/**
 * Adapt a `mysql2/promise` Pool (or any {@link Mysql2Pool}-shaped object) to sumak's
 * {@link Driver}. mysql2 uses `?` placeholders, which sumak's MySQL printer already emits, so
 * params flow through unchanged. A pool gets `transaction()` and `pin()`; a single connection
 * (no `getConnection()`) is declared `connection: "single"`.
 *
 * ```ts
 * import { createPool } from "mysql2/promise"
 * import { sumak } from "sumak"
 * import { mysql2Driver } from "sumak/drivers/mysql2"
 * import { mysqlDialect } from "sumak/mysql"
 *
 * const pool = createPool({ uri: process.env.DATABASE_URL })
 * const db = sumak({ dialect: mysqlDialect(), driver: mysql2Driver(pool), schema })
 * ```
 *
 * Transactions are begun as text (`SET TRANSACTION …`, `START TRANSACTION …`) on the checked-out
 * connection, because `beginTransaction()` takes no options.
 */
export function mysql2Driver(pool: Mysql2Pool | Mysql2Queryable): Driver {
  const runQuery = async (
    client: Mysql2Queryable,
    sql: string,
    params: readonly unknown[],
    opts: DriverCallOptions | undefined,
    on?: Lease,
  ): Promise<Row[]> => {
    const text = opts?.hints?.jsonText
    const sent = client.query({
      sql,
      values: [...params],
      timezone: "Z",
      supportBigNumbers: true,
      ...(text === undefined ? {} : { jsonStrings: true }),
    })
    on?.track(sent, sql)
    const task = sent.then(([rows, fields]) => {
      if (!Array.isArray(rows)) return [] as Row[]
      return text === undefined ? (rows as Row[]) : parseJsonExcept(rows as Row[], fields, text)
    })
    return withSignal(opts?.signal, task)
  }

  const runExecute = async (
    client: Mysql2Queryable,
    sql: string,
    params: readonly unknown[],
    opts: DriverCallOptions | undefined,
    on?: Lease,
  ): Promise<ExecuteResult> => {
    const sent = client.query(sql, [...params])
    on?.track(sent, sql)
    const task = sent.then(([result]) => {
      if (Array.isArray(result)) return { affected: result.length } satisfies ExecuteResult
      const ok = result as Mysql2OkPacket
      const affected = ok.affectedRows ?? 0
      const insertId = affected > 0 && isInsertStatement(sql) ? insertIdOf(ok.insertId) : undefined
      return (
        insertId === undefined ? { affected } : { affected, insertId }
      ) satisfies ExecuteResult
    })
    return withSignal(opts?.signal, task)
  }

  const bind = (client: Mysql2Queryable, on?: Lease): Driver => ({
    async query(sql, params, opts) {
      return runQuery(client, sql, params, opts, on)
    },
    async execute(sql, params, opts) {
      return runExecute(client, sql, params, opts, on)
    },
  })

  const base = bind(pool)

  if (!("getConnection" in pool) || typeof pool.getConnection !== "function") {
    return { ...base, connection: "single" }
  }
  const source = pool as Mysql2Pool

  const checkout = async <T>(
    signal: AbortSignal | undefined,
    use: (conn: Mysql2Connection, on: Lease) => Promise<T>,
  ): Promise<T> => {
    if (signal?.aborted) throw new AbortError()
    const conn = await source.getConnection()
    const on = lease(signal)
    try {
      if (signal?.aborted) throw new AbortError()
      return await use(conn, on)
    } finally {
      if (await on.finish()) conn.destroy()
      else conn.release()
    }
  }

  return {
    ...base,
    connection: "pooled",
    async transaction<T>(
      fn: (tx: Driver) => Promise<T>,
      options: DriverTransactionOptions = {},
    ): Promise<T> {
      const begin = beginStatements("mysql", options)
      return checkout(options.signal, async (conn, on) => {
        const send = async (sql: string): Promise<void> => {
          try {
            await conn.query(sql, [])
          } catch (err) {
            on.discard()
            throw err
          }
        }
        for (const sql of begin) await send(sql)
        if (options.signal?.aborted) {
          await send("ROLLBACK")
          throw new AbortError()
        }
        let result: T
        try {
          result = await fn(bind(conn, on))
        } catch (err) {
          await on.settled()
          try {
            await send("ROLLBACK")
          } catch (rollbackError) {
            attachRollbackError(err, rollbackError)
          }
          throw err
        }
        await on.settled()
        await send("COMMIT")
        return result
      })
    },
    async pin<T>(fn: (conn: Driver) => Promise<T>, options: DriverPinOptions = {}): Promise<T> {
      return checkout(options.signal, (conn, on) => fn(bind(conn, on)))
    },
  }
}
