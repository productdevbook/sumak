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
import { ResultDecodeError } from "../errors.ts"
import { parseJsonText } from "../utils/json-text.ts"
import { bufferOf } from "./buffer.ts"
import { once as oncePer } from "./init.ts"
import { lend } from "./lend.ts"
import { readRows } from "./mysql2-stream.ts"
import type { CoreConnection } from "./mysql2-stream.ts"
import { ready } from "./ready.ts"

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
  /** The callback-style connection a `mysql2/promise` one wraps; `.stream()` reads through it. */
  readonly connection?: unknown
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
  /**
   * Runs once on each connection, before its first statement, for settings of the session. A
   * connection it fails on is not used. Every statement then checks a connection out of the pool.
   *
   * ```ts
   * import { createPool } from "mysql2/promise"
   * import { mysql2Driver } from "sumak/drivers/mysql2"
   *
   * const driver = mysql2Driver(createPool({ uri: process.env.DATABASE_URL }), {
   *   init: (connection) => connection.query("SET SESSION max_execution_time = 30000"),
   * })
   * ```
   */
  init?(connection: Mysql2Queryable): unknown
}

export interface Mysql2Pool extends Mysql2Queryable {
  /** The callback-style pool a `mysql2/promise` one wraps; its connections can stream. */
  readonly pool?: unknown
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

type Hints = NonNullable<DriverCallOptions["hints"]>

/** Whether some column may need its JSON parsed here. */
const readsJson = (hints: DriverCallOptions["hints"]): hints is Hints =>
  hints?.jsonText !== undefined || hints?.json !== undefined

const valuesOf = (params: readonly unknown[]): unknown[] =>
  params.map((value) => (value instanceof Uint8Array ? bufferOf(value) : value))

/** The columns whose JSON is still text: mysql2 parses what the server marks, unless told not to. */
function jsonColumns(fields: unknown, { jsonText, json = [] }: Hints): string[] {
  if (!Array.isArray(fields)) return []
  return (fields as { name: string; columnType?: number; extendedFormat?: string }[])
    .filter((f) => {
      const marked = f.extendedFormat === "json" || f.columnType === MYSQL_TYPE_JSON
      if (jsonText === undefined) return !marked && json.includes(f.name)
      return !jsonText.includes(f.name) && (marked || json.includes(f.name))
    })
    .map((f) => f.name)
}

function parseJson(row: Row, columns: readonly string[]): Row {
  for (const name of columns) {
    const value = row[name]
    if (typeof value !== "string") continue
    try {
      row[name] = parseJsonText(value)
    } catch {
      throw new ResultDecodeError({
        codec: "json",
        reason: "the text is not valid JSON",
        column: name,
      })
    }
  }
  return row
}

interface Lent {
  readonly conn: Mysql2Connection
  readonly on: Lease
  /** Gives the connection back; true when it was destroyed instead. */
  readonly close: () => Promise<boolean>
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
  const pooled = "getConnection" in pool && typeof pool.getConnection === "function"
  const core = pooled ? (pool as Mysql2Pool).pool : pool.connection
  const streams = typeof core === "object" && core !== null
  // The promise pool wraps the same connection anew each time it lends it.
  const setUp = oncePer(options.init?.bind(options), (client: Mysql2Queryable) =>
    typeof client.connection === "object" && client.connection !== null
      ? client.connection
      : client,
  )
  const says = {
    name: "mysql2Driver",
    capabilities: {
      dialect: "mysql",
      transactions: "interactive",
      savepoints: true,
      isolation: ["READ UNCOMMITTED", "READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"],
      stream: streams ? "exclusive" : false,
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
    await setUp?.(client)
    await ready(signal, on)
    const sent = start()
    on?.track(sent, sql)
    const id = client.threadId
    return withSignal(signal, sent, () => {
      if (on && cancelConnection && Number.isSafeInteger(id)) {
        on.cancel(sent, (live) => stop(id!, live))
      }
    })
  }

  const readOptions = (
    sql: string,
    params: readonly unknown[],
    opts: DriverCallOptions | undefined,
  ): Mysql2QueryOptions => ({
    sql,
    values: valuesOf(params),
    timezone: "Z",
    supportBigNumbers: true,
    ...(opts?.hints?.jsonText === undefined ? {} : { jsonStrings: true }),
  })

  const runQuery = async (
    client: Mysql2Queryable,
    sql: string,
    params: readonly unknown[],
    opts: DriverCallOptions | undefined,
    on?: Lease,
  ): Promise<Row[]> => {
    const hints = opts?.hints
    const [rows, fields] = await send(client, sql, opts, on, () =>
      client.query(readOptions(sql, params, opts)),
    )
    if (!Array.isArray(rows)) return []
    if (readsJson(hints)) {
      const columns = jsonColumns(fields, hints)
      for (const row of rows as Row[]) parseJson(row, columns)
    }
    return rows as Row[]
  }

  const rows = async function* (
    client: Mysql2Queryable,
    sql: string,
    params: readonly unknown[],
    opts: DriverCallOptions | undefined,
    on: Lease,
    own: boolean,
  ): AsyncGenerator<Row> {
    const signal = opts?.signal
    await setUp?.(client)
    await ready(signal, on)
    const hints = opts?.hints
    const id = client.threadId
    const kill = cancelConnection !== undefined && Number.isSafeInteger(id)
    yield* readRows({
      core: client.connection as CoreConnection<Mysql2QueryOptions>,
      query: readOptions(sql, params, opts),
      sql,
      batchSize: opts?.batchSize ?? 100,
      signal,
      on,
      read: (fields) => {
        if (!readsJson(hints)) return (row) => row
        const columns = jsonColumns(fields, hints)
        return (row) => parseJson(row, columns)
      },
      stop: kill ? (sent) => on.cancel(sent, (live) => stop(id!, live)) : undefined,
      own,
    })
  }

  const runExecute = async (
    client: Mysql2Queryable,
    sql: string,
    params: readonly unknown[],
    opts: DriverCallOptions | undefined,
    on?: Lease,
  ): Promise<ExecuteResult> => {
    const [result] = await send(client, sql, opts, on, () => client.query(sql, valuesOf(params)))
    if (Array.isArray(result)) return { affected: result.length }
    const affected = result.affectedRows ?? 0
    const insertId =
      affected > 0 && isInsertStatement(sql) ? insertIdOf(result.insertId) : undefined
    return insertId === undefined ? { affected } : { affected, insertId }
  }

  const bind = (client: Mysql2Queryable, on: Lease): Driver => ({
    ...says,
    connection: "single",
    ...(streams
      ? {
          stream: (sql: string, params: readonly unknown[], opts?: DriverCallOptions) =>
            rows(client, sql, params, opts, on, false),
        }
      : {}),
    async query(sql, params, opts) {
      return runQuery(client, sql, params, opts, on)
    },
    async execute(sql, params, opts) {
      return runExecute(client, sql, params, opts, on)
    },
  })

  const closing: Pick<Driver, "close"> =
    typeof pool.end === "function" ? { close: () => pool.end!() } : {}

  if (!pooled) return { ...bind(pool, lease()), ...closing }
  const source = pool as Mysql2Pool

  const open = async (signal: AbortSignal | undefined): Promise<Lent> => {
    if (signal?.aborted) throw abortError(signal)
    const conn = await source.getConnection()
    const on = lease(signal)
    const close = async (): Promise<boolean> => {
      const destroy = await on.finish()
      if (destroy) conn.destroy()
      else conn.release()
      return destroy
    }
    try {
      await setUp?.(conn)
    } catch (error) {
      on.discard()
      await close()
      throw error
    }
    if (signal?.aborted) {
      await close()
      throw abortError(signal)
    }
    return { conn, on, close }
  }

  const checkout = async <T>(
    signal: AbortSignal | undefined,
    use: (conn: Mysql2Connection, on: Lease) => Promise<T>,
  ): Promise<T> => {
    const { conn, on, close } = await open(signal)
    try {
      return await use(conn, on)
    } finally {
      await close()
    }
  }

  // A statement that may be cancelled needs a connection of its own, whose thread id is known.
  const once = <T>(
    signal: AbortSignal | undefined,
    use: (client: Mysql2Queryable, on?: Lease) => Promise<T>,
  ): Promise<T> =>
    setUp || (signal && cancelConnection) ? withSignal(signal, checkout(signal, use)) : use(source)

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
    ...(streams
      ? {
          async *stream(sql: string, params: readonly unknown[], opts?: DriverCallOptions) {
            const signal = opts?.signal
            const { conn, on, close } = await lend(signal, open(signal))
            const socket = (conn.connection as CoreConnection<unknown> | undefined)?.stream
            try {
              yield* rows(conn, sql, params, opts, on, true)
            } finally {
              // destroy() only ends the connection: the server would send every row left first.
              const closing = close().then((gone) => {
                if (gone) socket?.destroy?.()
              })
              if (!signal?.aborted) await closing
            }
          },
        }
      : {}),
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
