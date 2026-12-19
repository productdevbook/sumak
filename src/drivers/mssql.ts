import { lease } from "../driver/lease.ts"
import type { Lease } from "../driver/lease.ts"
import {
  assertTransactionOptions,
  attachRollbackError,
  isolationReset,
} from "../driver/transaction.ts"
import type {
  Driver,
  DriverCallOptions,
  DriverPinOptions,
  DriverTransactionOptions,
  ExecuteResult,
  Row,
  TransactionOptions,
} from "../driver/types.ts"
import { AbortError, withSignal } from "../driver/types.ts"

export interface MssqlResult {
  recordset?: Record<string, unknown>[]
  recordsets?: Record<string, unknown>[][]
  rowsAffected: number[]
}

/**
 * Narrow slice of the `mssql` (tedious-based) package's ConnectionPool
 * surface. `Request` objects carry per-statement parameter bindings
 * via `.input(name, value)` and ultimately speak `.query(sql)` /
 * `.batch(sql)`. sumak's MSSQL printer emits `@p0`, `@p1`, … so we
 * bind each positional param under `p${i}`.
 */
export interface MssqlRequest {
  input(name: string, value: unknown): MssqlRequest
  /**
   * `mssql`'s real `.query<T>(sql)` takes a generic to annotate the
   * row type; sumak doesn't need it and declares the erased form so a
   * hand-rolled mock with concrete `Record<string, unknown>` rows is
   * assignable to {@link MssqlRequest}. Drivers whose typings force a
   * generic can be cast at the call site (`pool as MssqlPool`).
   */
  query(sql: string): Promise<MssqlResult>
  /**
   * `query()` wraps the text in `sp_executesql`, where `BEGIN TRANSACTION` fails and a `SET` is
   * undone on return; `batch()` sends it as it is. Used for statements without parameters.
   */
  batch?(sql: string): Promise<MssqlResult>
  /**
   * Optional native cancellation — the `mssql` package's Request
   * object exposes `.cancel()` which sends an attention token down
   * the wire. sumak's adapter wires `AbortSignal` to it when the
   * method exists so aborted queries really stop on the server
   * rather than merely rejecting on the client side.
   */
  cancel?(): void
}

export interface MssqlTransaction {
  /** `level` is one of the `mssql` package's `ISOLATION_LEVEL` numbers. */
  begin(level?: number): Promise<void>
  commit(): Promise<void>
  rollback(): Promise<void>
  request(): MssqlRequest
}

export interface MssqlPool {
  request(): MssqlRequest
  transaction(): MssqlTransaction
  /**
   * The `mssql` package's `ConnectionPool.acquire()` / `release()`. When both are present the
   * driver has `pin()`: requests are made on the one acquired connection.
   */
  acquire?(requester: unknown): Promise<unknown>
  release?(connection: unknown): unknown
  readonly config?: unknown
}

const ISOLATION_LEVEL: Record<NonNullable<TransactionOptions["isolation"]>, number> = {
  "READ UNCOMMITTED": 1,
  "READ COMMITTED": 2,
  "REPEATABLE READ": 3,
  SERIALIZABLE: 4,
  SNAPSHOT: 5,
}

/**
 * Adapt a `mssql` ConnectionPool (or any {@link MssqlPool}-shaped
 * object) to sumak's {@link Driver}. sumak's MSSQL printer emits `@p0`,
 * `@p1`, … placeholders; this adapter binds the positional params list
 * to those names via `request.input("p" + i, value)`.
 *
 * ```ts
 * import sql from "mssql"
 * import { sumak } from "sumak"
 * import { mssqlDriver } from "sumak/drivers/mssql"
 * import { mssqlDialect } from "sumak/mssql"
 *
 * const pool = await sql.connect(process.env.DATABASE_URL!)
 * const db = sumak({ dialect: mssqlDialect(), driver: mssqlDriver(pool), schema })
 * ```
 *
 * Transactions go through the package's Transaction object, `begin(level)` carrying the
 * isolation level; a level other than the default is set back to READ COMMITTED before the
 * transaction ends, so it does not outlive it on the pooled connection.
 */
export function mssqlDriver(pool: MssqlPool): Driver {
  const bindParams = (request: MssqlRequest, params: readonly unknown[]): MssqlRequest => {
    for (let i = 0; i < params.length; i++) {
      request.input(`p${i}`, params[i])
    }
    return request
  }

  const sendBatch = (request: MssqlRequest, sql: string): Promise<MssqlResult> =>
    request.batch ? request.batch(sql) : request.query(sql)

  const runQuery = async (
    requestFactory: () => MssqlRequest,
    sql: string,
    params: readonly unknown[],
    opts: DriverCallOptions | undefined,
    on?: Lease,
  ): Promise<Row[]> => {
    const request = bindParams(requestFactory(), params)
    const sent = request.query(sql)
    on?.track(sent, sql)
    const task = sent.then((r) => (r.recordset ?? []) as Row[])
    return withSignal(opts?.signal, task, () => request.cancel?.())
  }

  const runExecute = async (
    requestFactory: () => MssqlRequest,
    sql: string,
    params: readonly unknown[],
    opts: DriverCallOptions | undefined,
    on?: Lease,
  ): Promise<ExecuteResult> => {
    const request = bindParams(requestFactory(), params)
    const sent = on && params.length === 0 ? sendBatch(request, sql) : request.query(sql)
    on?.track(sent, sql)
    const task = sent.then((r) => {
      // `rowsAffected` is an array (one entry per result set); for a
      // single-statement request the first slot holds the total.
      const affected = Array.isArray(r.rowsAffected) ? (r.rowsAffected[0] ?? 0) : 0
      return { affected } satisfies ExecuteResult
    })
    return withSignal(opts?.signal, task, () => request.cancel?.())
  }

  const bind = (requestFactory: () => MssqlRequest, on?: Lease): Driver => ({
    async query(sql, params, opts) {
      return runQuery(requestFactory, sql, params, opts, on)
    },
    async execute(sql, params, opts) {
      return runExecute(requestFactory, sql, params, opts, on)
    },
  })

  const base: Driver = { ...bind(() => pool.request()), connection: "pooled" }

  const transaction = async <T>(
    fn: (tx: Driver) => Promise<T>,
    options: DriverTransactionOptions = {},
  ): Promise<T> => {
    assertTransactionOptions("mssql", options)
    if (options.signal?.aborted) throw new AbortError()
    const tx = pool.transaction()
    if (options.isolation === undefined) await tx.begin()
    else await tx.begin(ISOLATION_LEVEL[options.isolation])
    const reset = isolationReset("mssql", options)
    const end = async (method: "commit" | "rollback"): Promise<void> => {
      if (reset && options.isolation !== "READ COMMITTED") {
        try {
          await sendBatch(tx.request(), reset)
        } catch {
          // The transaction still ends; the level then lasts until the pool closes the connection.
        }
      }
      // The package closes the connection itself when its COMMIT or ROLLBACK fails.
      await tx[method]()
    }
    if (options.signal?.aborted) {
      await end("rollback")
      throw new AbortError()
    }
    const on = lease(undefined)
    let result: T
    try {
      result = await fn(bind(() => tx.request(), on))
    } catch (err) {
      // The transaction refuses to end while one of its requests is in progress.
      await on.settled()
      try {
        await end("rollback")
      } catch (rollbackError) {
        attachRollbackError(err, rollbackError)
      }
      throw err
    }
    await on.settled()
    await end("commit")
    return result
  }

  const { acquire, release } = pool
  if (typeof acquire !== "function" || typeof release !== "function") {
    return { ...base, transaction }
  }

  const pin = async <T>(
    fn: (conn: Driver) => Promise<T>,
    options: DriverPinOptions = {},
  ): Promise<T> => {
    const signal = options.signal
    if (signal?.aborted) throw new AbortError()
    const probe = pool.request()
    const connection = await acquire.call(pool, probe)
    const on = lease(signal)
    // A request whose parent lends it the acquired connection: the package's Request asks its
    // parent for a connection and gives it back after each statement.
    const parent = {
      connected: true,
      config: pool.config,
      acquire(
        _requester: unknown,
        callback?: (err: unknown, conn?: unknown, config?: unknown) => void,
      ): unknown {
        if (!callback) return Promise.resolve(connection)
        queueMicrotask(() => callback(null, connection, pool.config))
        return parent
      },
      release(): unknown {
        return parent
      },
    }
    const Request = probe.constructor as new (parent: unknown) => MssqlRequest
    try {
      if (signal?.aborted) throw new AbortError()
      return await fn(bind(() => new Request(parent), on))
    } finally {
      // The package's pool closes a connection marked this way when it is given back.
      if (await on.finish()) (connection as { hasError?: boolean }).hasError = true
      release.call(pool, connection)
    }
  }

  return { ...base, transaction, pin }
}
