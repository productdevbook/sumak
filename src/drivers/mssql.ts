import { lease } from "../driver/lease.ts"
import type { Lease } from "../driver/lease.ts"
import { setStatements, unsetStatements } from "../driver/settings.ts"
import type { SettingStatement } from "../driver/settings.ts"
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
import { abortError, withSignal } from "../driver/types.ts"
import type { ParamType } from "../types.ts"

export interface MssqlResult {
  recordset?: Record<string, unknown>[]
  recordsets?: unknown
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
  /** The form that names the parameter's SQL Server type: `input("p0", sql.VarChar(40), value)`. */
  input(name: string, type: unknown, value: unknown): MssqlRequest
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
   * Sends an attention token on the connection of the request, which stops the statement on the
   * server. The server acknowledges it on the same connection, so a pooled one can be used again.
   */
  cancel?(): void
}

export interface MssqlTransaction {
  /** `level` is one of the `mssql` package's `ISOLATION_LEVEL` numbers. */
  begin(level?: number): Promise<unknown>
  commit(): Promise<void>
  rollback(): Promise<void>
  request(): MssqlRequest
}

export interface MssqlPool {
  request(): MssqlRequest
  transaction(): MssqlTransaction
  /**
   * The `mssql` package's `ConnectionPool.acquire()` / `release()`. When both are present the
   * driver has `pin()` and takes the `settings` of a transaction: requests are made on the one
   * acquired connection.
   */
  acquire?(requester: unknown): Promise<unknown>
  release?(connection: unknown): unknown
  /** Closes the pool; `db.close()` calls it. */
  close?(): Promise<unknown>
  readonly config?: unknown
}

/**
 * The type constructors of the `mssql` package: pass the module itself (`import sql from "mssql"`).
 * With them the driver binds a parameter as the type of the column it is compared with or
 * written to, which keeps the milliseconds of a `datetime2` (an untyped `Date` is a `DateTime`,
 * rounded to 3.33 ms) and the index of a `varchar` column usable.
 */
export interface MssqlTypes {
  VarChar(length?: number): unknown
  NVarChar(length?: number): unknown
  Char(length?: number): unknown
  NChar(length?: number): unknown
  Decimal(precision?: number, scale?: number): unknown
  readonly DateTime2: unknown
  readonly BigInt: unknown
}

export interface MssqlDriverOptions {
  /** The `mssql` module; without it every parameter is bound untyped. */
  readonly types?: MssqlTypes
}

const INTEGER = /^-?\d+$/
const UNZONED_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/

/** Whether a decimal keeps every digit of the value; a value it would round or refuse does not fit. */
const fits = (text: string, precision: number, scale: number): boolean => {
  const digits = /^-?0*(\d*)(?:\.(\d*?)0*)?$/.exec(text)
  if (digits === null) return false
  return digits[1]!.length <= precision - scale && (digits[2] ?? "").length <= scale
}

const isAscii = (text: string): boolean => {
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 127) return false
  return true
}

const bufferOf = (bytes: Uint8Array): Uint8Array => {
  const node = (
    globalThis as {
      Buffer?: { from(buffer: ArrayBufferLike, offset: number, length: number): Uint8Array }
    }
  ).Buffer
  return node === undefined ? bytes : node.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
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
 * const db = sumak({ dialect: mssqlDialect(), driver: mssqlDriver(pool, { types: sql }), schema })
 * ```
 *
 * Transactions go through the package's Transaction object, `begin(level)` carrying the
 * isolation level; a level other than the default is set back to READ COMMITTED before the
 * transaction ends, so it does not outlive it on the pooled connection.
 */
export function mssqlDriver(pool: MssqlPool, options: MssqlDriverOptions = {}): Driver {
  const types = options.types
  const utc =
    (pool.config as { options?: { useUTC?: boolean } } | undefined)?.options?.useUTC !== false

  const typedInput = (type: ParamType, value: unknown): [unknown, unknown] | undefined => {
    if (types === undefined) return undefined
    switch (type.kind) {
      case "varchar":
      case "char": {
        if (typeof value !== "string" || value.length > type.length) return undefined
        const ascii = isAscii(value)
        const make =
          type.kind === "varchar"
            ? ascii
              ? types.VarChar
              : types.NVarChar
            : ascii
              ? types.Char
              : types.NChar
        return [make.call(types, type.length), value]
      }
      case "datetime2":
        if (!utc) return undefined
        if (value instanceof Date) return [types.DateTime2, value]
        if (typeof value === "string" && UNZONED_ISO.test(value)) {
          return [types.DateTime2, new Date(`${value}Z`)]
        }
        return undefined
      case "bigint":
        if (typeof value === "bigint" || (typeof value === "string" && INTEGER.test(value))) {
          return [types.BigInt, value]
        }
        return undefined
      case "decimal":
        if (typeof value !== "string" && typeof value !== "number") return undefined
        if (!fits(String(value), type.precision, type.scale)) return undefined
        return [types.Decimal(type.precision, type.scale), value]
    }
  }

  const bindParams = (
    request: MssqlRequest,
    params: readonly unknown[],
    opts?: DriverCallOptions,
  ): MssqlRequest => {
    const paramTypes = opts?.paramTypes
    for (let i = 0; i < params.length; i++) {
      let value = params[i]
      const type = paramTypes?.[i]
      const typed = type === undefined ? undefined : typedInput(type, value)
      if (typed !== undefined) {
        request.input(`p${i}`, typed[0], typed[1])
        continue
      }
      if (value instanceof Date && types !== undefined && utc) {
        request.input(`p${i}`, types.DateTime2, value)
        continue
      }
      if (value instanceof Uint8Array) value = bufferOf(value)
      request.input(`p${i}`, value)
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
    if (opts?.signal?.aborted) throw abortError(opts.signal)
    const request = bindParams(requestFactory(), params, opts)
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
    if (opts?.signal?.aborted) throw abortError(opts.signal)
    const request = bindParams(requestFactory(), params, opts)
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

  const says = {
    name: "mssqlDriver",
    capabilities: {
      dialect: "mssql",
      transactions: "interactive",
      savepoints: true,
      isolation: [
        "READ UNCOMMITTED",
        "READ COMMITTED",
        "REPEATABLE READ",
        "SERIALIZABLE",
        "SNAPSHOT",
      ],
      stream: false,
      cancel: "server",
      namedStatements: false,
      settings: typeof pool.acquire === "function" && typeof pool.release === "function",
      copy: false,
    },
  } satisfies Pick<Driver, "name" | "capabilities">

  const bind = (requestFactory: () => MssqlRequest, on?: Lease): Driver => ({
    ...says,
    connection: "single",
    async query(sql, params, opts) {
      return runQuery(requestFactory, sql, params, opts, on)
    },
    async execute(sql, params, opts) {
      return runExecute(requestFactory, sql, params, opts, on)
    },
  })

  const base: Driver = {
    ...bind(() => pool.request()),
    connection: "pooled",
    ...(typeof pool.close === "function"
      ? {
          close: async () => {
            await pool.close!()
          },
        }
      : {}),
  }

  const runIn = async <T>(
    tx: MssqlTransaction,
    fn: (tx: Driver) => Promise<T>,
    options: DriverTransactionOptions,
    settings: readonly SettingStatement[],
  ): Promise<T> => {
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
      throw abortError(options.signal)
    }
    const on = lease()
    let result: T
    try {
      for (const { sql, params } of settings) await bindParams(tx.request(), params).query(sql)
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

  /** Runs `use` on one connection of the pool, for requests and transactions made on `parent`. */
  const onConnection = async <T>(
    signal: AbortSignal | undefined,
    use: (parent: object, request: () => MssqlRequest, on: Lease) => Promise<T>,
  ): Promise<T> => {
    if (signal?.aborted) throw abortError(signal)
    const probe = pool.request()
    const connection = await pool.acquire!(probe)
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
      if (signal?.aborted) throw abortError(signal)
      return await use(parent, () => new Request(parent), on)
    } finally {
      // The package's pool closes a connection marked this way when it is given back.
      if (await on.finish()) (connection as { hasError?: boolean }).hasError = true
      pool.release!(connection)
    }
  }

  const transaction = async <T>(
    fn: (tx: Driver) => Promise<T>,
    options: DriverTransactionOptions = {},
  ): Promise<T> => {
    assertTransactionOptions("mssql", options)
    if (options.signal?.aborted) throw abortError(options.signal)
    const settings = setStatements("mssql", options.settings)
    if (settings.length === 0) return runIn(pool.transaction(), fn, options, settings)
    // COMMIT and ROLLBACK give the connection back to the parent of the transaction, and the
    // session keeps the settings: the pool gets it only once they are unset.
    return onConnection(options.signal, async (parent, request, on) => {
      const Transaction = pool.transaction().constructor as new (
        parent: unknown,
      ) => MssqlTransaction
      try {
        return await runIn(new Transaction(parent), fn, options, settings)
      } finally {
        try {
          for (const { sql, params } of unsetStatements("mssql", options.settings)) {
            await bindParams(request(), params).query(sql)
          }
        } catch {
          on.discard()
        }
      }
    })
  }

  if (typeof pool.acquire !== "function" || typeof pool.release !== "function") {
    return { ...base, transaction }
  }

  const pin = <T>(fn: (conn: Driver) => Promise<T>, options: DriverPinOptions = {}): Promise<T> =>
    onConnection(options.signal, (_parent, request, on) => fn(bind(request, on)))

  return { ...base, transaction, pin }
}
