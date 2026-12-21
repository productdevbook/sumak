import { insertIdOf, isInsertStatement } from "../driver/insert-id.ts"
import { lease } from "../driver/lease.ts"
import type { Lease } from "../driver/lease.ts"
import { setStatements, unsetStatements } from "../driver/settings.ts"
import { attachRollbackError, beginStatements } from "../driver/transaction.ts"
import type {
  Driver,
  DriverCallOptions,
  DriverPinOptions,
  DriverTransactionOptions,
  ExecuteResult,
  Row,
} from "../driver/types.ts"
import { abortError, withSignal } from "../driver/types.ts"
import { parseJsonText } from "../utils/json-text.ts"

/**
 * Narrow slice of `mysql2`'s promise pool surface. The real package
 * exports `Pool` / `PoolConnection` with many additional methods; sumak
 * only needs `query` + the connection lifecycle. Shaping the dependency
 * this way lets callers pass in a real `mysql2.Pool` without a peer
 * import and lets tests hand in a mock with the same three methods.
 */
export interface Mysql2Queryable {
  /** Closes the pool or the connection; `db.close()` calls it. */
  end?(): Promise<void>
  /** The server's id of this connection; what `KILL QUERY` names. */
  readonly threadId?: number | null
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

/** A connection of its own that sends one `KILL QUERY` and is closed. */
export interface Mysql2CancelConnection {
  query(sql: string): Promise<unknown>
  end(): Promise<unknown>
}

export interface Mysql2DriverOptions {
  /**
   * Opens a connection outside the pool. With it, a signal or a time limit stops the statement on
   * the server with `KILL QUERY`; without it the call rejects and the statement runs on.
   *
   * ```ts
   * import { createConnection, createPool } from "mysql2/promise"
   * import { mysql2Driver } from "sumak/drivers/mysql2"
   *
   * const config = { uri: process.env.DATABASE_URL }
   * const driver = mysql2Driver(createPool(config), {
   *   cancelConnection: () => createConnection(config),
   * })
   * ```
   */
  readonly cancelConnection?: () => Mysql2CancelConnection | Promise<Mysql2CancelConnection>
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
export function mysql2Driver(
  pool: Mysql2Pool | Mysql2Queryable,
  options: Mysql2DriverOptions = {},
): Driver {
  const { cancelConnection } = options
  const says = {
    name: "mysql2Driver",
    capabilities: {
      dialect: "mysql",
      transactions: "interactive",
      savepoints: true,
      isolation: ["READ UNCOMMITTED", "READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"],
      stream: false,
      cancel: cancelConnection ? "server" : "local",
      namedStatements: false,
      settings: true,
      copy: false,
    },
  } satisfies Pick<Driver, "name" | "capabilities">

  const stop = async (threadId: number, live: () => boolean): Promise<void> => {
    const other = await cancelConnection!()
    try {
      if (live()) await other.query(`KILL QUERY ${threadId}`)
    } finally {
      await other.end()
    }
  }

  const send = async <T>(
    client: Mysql2Queryable,
    sql: string,
    opts: DriverCallOptions | undefined,
    on: Lease | undefined,
    start: () => Promise<T>,
  ): Promise<T> => {
    const signal = opts?.signal
    if (signal?.aborted) throw abortError(signal)
    const cancelling = on?.cancelling()
    if (cancelling) {
      await withSignal(signal, cancelling)
      if (signal?.aborted) throw abortError(signal)
    }
    const sent = start()
    on?.track(sent, sql)
    const id = client.threadId
    return withSignal(signal, sent, () => {
      if (on && cancelConnection && Number.isSafeInteger(id)) {
        on.cancel(sent, (live) => stop(id!, live))
      }
    })
  }

  const runQuery = async (
    client: Mysql2Queryable,
    sql: string,
    params: readonly unknown[],
    opts: DriverCallOptions | undefined,
    on?: Lease,
  ): Promise<Row[]> => {
    const text = opts?.hints?.jsonText
    const [rows, fields] = await send(client, sql, opts, on, () =>
      client.query({
        sql,
        values: [...params],
        timezone: "Z",
        supportBigNumbers: true,
        ...(text === undefined ? {} : { jsonStrings: true }),
      }),
    )
    if (!Array.isArray(rows)) return []
    return text === undefined ? (rows as Row[]) : parseJsonExcept(rows as Row[], fields, text)
  }

  const runExecute = async (
    client: Mysql2Queryable,
    sql: string,
    params: readonly unknown[],
    opts: DriverCallOptions | undefined,
    on?: Lease,
  ): Promise<ExecuteResult> => {
    const [result] = await send(client, sql, opts, on, () => client.query(sql, [...params]))
    if (Array.isArray(result)) return { affected: result.length }
    const affected = result.affectedRows ?? 0
    const insertId =
      affected > 0 && isInsertStatement(sql) ? insertIdOf(result.insertId) : undefined
    return insertId === undefined ? { affected } : { affected, insertId }
  }

  const bind = (client: Mysql2Queryable, on?: Lease): Driver => ({
    ...says,
    connection: "single",
    async query(sql, params, opts) {
      return runQuery(client, sql, params, opts, on)
    },
    async execute(sql, params, opts) {
      return runExecute(client, sql, params, opts, on)
    },
  })

  const closing: Pick<Driver, "close"> =
    typeof pool.end === "function" ? { close: () => pool.end!() } : {}

  if (!("getConnection" in pool) || typeof pool.getConnection !== "function") {
    return { ...bind(pool, lease()), ...closing }
  }
  const source = pool as Mysql2Pool

  const checkout = async <T>(
    signal: AbortSignal | undefined,
    use: (conn: Mysql2Connection, on: Lease) => Promise<T>,
  ): Promise<T> => {
    if (signal?.aborted) throw abortError(signal)
    const conn = await source.getConnection()
    const on = lease(signal)
    try {
      if (signal?.aborted) throw abortError(signal)
      return await use(conn, on)
    } finally {
      if (await on.finish()) conn.destroy()
      else conn.release()
    }
  }

  // A statement that may be cancelled needs a connection of its own, whose thread id is known.
  const once = <T>(
    signal: AbortSignal | undefined,
    use: (client: Mysql2Queryable, on?: Lease) => Promise<T>,
  ): Promise<T> =>
    signal && cancelConnection ? withSignal(signal, checkout(signal, use)) : use(source)

  return {
    ...says,
    ...closing,
    connection: "pooled",
    async query(sql, params, opts) {
      return once(opts?.signal, (client, on) => runQuery(client, sql, params, opts, on))
    },
    async execute(sql, params, opts) {
      return once(opts?.signal, (client, on) => runExecute(client, sql, params, opts, on))
    },
    async transaction<T>(
      fn: (tx: Driver) => Promise<T>,
      options: DriverTransactionOptions = {},
    ): Promise<T> {
      const begin = beginStatements("mysql", options)
      const settings = setStatements("mysql", options.settings)
      return checkout(options.signal, async (conn, on) => {
        const send = async (sql: string, params: readonly unknown[] = []): Promise<void> => {
          try {
            await conn.query(sql, [...params])
          } catch (err) {
            on.discard()
            throw err
          }
        }
        // A user variable lives as long as the session, so the next user of the connection would
        // read it.
        const unset = async (): Promise<void> => {
          try {
            for (const { sql } of unsetStatements("mysql", options.settings)) await send(sql)
          } catch {
            // The connection is destroyed.
          }
        }
        for (const sql of begin) await send(sql)
        if (options.signal?.aborted) {
          await send("ROLLBACK")
          throw abortError(options.signal)
        }
        let result: T
        try {
          for (const { sql, params } of settings) await send(sql, params)
          result = await fn(bind(conn, on))
        } catch (err) {
          await on.settled()
          try {
            await send("ROLLBACK")
          } catch (rollbackError) {
            attachRollbackError(err, rollbackError)
          }
          await unset()
          throw err
        }
        await on.settled()
        await send("COMMIT")
        await unset()
        return result
      })
    },
    async pin<T>(fn: (conn: Driver) => Promise<T>, options: DriverPinOptions = {}): Promise<T> {
      return checkout(options.signal, (conn, on) => fn(bind(conn, on)))
    },
  }
}
