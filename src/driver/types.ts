import type { Engine } from "../dialect/types.ts"
import { SumakError } from "../errors.ts"
import type { CompiledQuery, ParamType } from "../types.ts"

/**
 * A single row returned from the database. Shape depends on the query's
 * column list — sumak's builder layer tracks this statically, but the
 * driver interface is intentionally untyped (drivers don't know about
 * sumak's type parameters).
 */
export type Row = Record<string, unknown>

/**
 * Result of an `execute` (non-SELECT) call.
 */
export interface ExecuteResult {
  /** Rows affected by the statement (INSERT/UPDATE/DELETE). */
  affected: number
  /**
   * The generated id of an INSERT, on MySQL and SQLite only. MySQL reports the first id of a
   * multi-row insert, SQLite the last. A `number` when it is a safe integer, a `bigint`
   * otherwise. Absent for any statement but an INSERT that inserted a row.
   */
  insertId?: number | bigint
}

/**
 * Driver interface — the single contract between sumak and an
 * underlying database client (pg, mysql2, better-sqlite3, tedious, …).
 *
 * sumak never imports a driver; user code provides this interface. The
 * sumak repository may ship thin convenience adapters, but they remain
 * optional — implementing `Driver` directly is 5–15 lines of glue.
 *
 * ```ts
 * // A minimal node-postgres adapter (sumak has no dependency on pg).
 * import { Pool } from "pg"
 * import type { Driver } from "sumak"
 *
 * export function pgDriver(pool: Pool): Driver {
 *   return {
 *     async query(sql, params) {
 *       const r = await pool.query(sql, [...params])
 *       return r.rows
 *     },
 *     async execute(sql, params) {
 *       const r = await pool.query(sql, [...params])
 *       return { affected: r.rowCount ?? 0 }
 *     },
 *   }
 * }
 * ```
 *
 * **Error model.** Drivers are expected to throw on SQL / connection
 * errors. sumak does not wrap driver errors — they surface unchanged to
 * the caller so tooling like retry wrappers and connection-pool
 * instrumentation keeps working.
 */
/**
 * Per-call options shared by {@link Driver.query} and
 * {@link Driver.execute}. Kept open so follow-ups (per-query timeout,
 * prepared-statement hints) can land additively without renaming.
 */
export interface DriverCallOptions {
  /**
   * Abort signal. When the signal fires mid-flight the driver should
   * attempt to cancel the in-progress statement — the exact mechanism
   * depends on the wire protocol (PG has a Cancel message; mysql2 has
   * `connection.destroy()` as the last resort; better-sqlite3 is
   * synchronous so the signal is checked pre-call only). Drivers that
   * can't truly cancel should still reject with `AbortError` when the
   * signal is already aborted at call time.
   */
  readonly signal?: AbortSignal
  /**
   * A stable name for this statement, when the caller knows the SQL text will
   * not change between calls — which is what a compiled query guarantees.
   *
   * A driver that can keep server-side prepared statements should use it;
   * PostgreSQL parses and plans the statement once per connection and reuses
   * the plan afterwards. Measured against pglite, the same query costs 243µs
   * prepared and 303µs not, which is twenty times what compiling it client-side
   * ever cost.
   *
   * Drivers that cannot do this ignore it, and the query runs as it always did.
   */
  readonly statementName?: string
  /**
   * The database type of each parameter where the printer knows the column (SQL Server only),
   * parallel to the parameters; a driver that cannot use it ignores it.
   */
  readonly paramTypes?: readonly (ParamType | undefined)[]
  /** What the rows will need, so a driver can choose client options; a driver may ignore it. */
  readonly hints?: {
    /** A column decodes to a `bigint`: read integers exactly. */
    readonly bigint?: boolean
    /** Output columns to return as the JSON text the server sent; other JSON columns stay parsed. */
    readonly jsonText?: readonly string[]
  }
}

export interface TransactionOptions {
  readonly isolation?:
    | "READ UNCOMMITTED"
    | "READ COMMITTED"
    | "REPEATABLE READ"
    | "SERIALIZABLE"
    | "SNAPSHOT"
  readonly readOnly?: boolean
  readonly deferrable?: boolean
  readonly consistentSnapshot?: boolean
  readonly locking?: "DEFERRED" | "IMMEDIATE" | "EXCLUSIVE"
}

export interface DriverTransactionOptions extends TransactionOptions {
  readonly signal?: AbortSignal
}

export interface DriverPinOptions {
  readonly signal?: AbortSignal
}

export interface Driver {
  /**
   * `"single"`: one connection serves every call, so sumak may send BEGIN / COMMIT itself and
   * serialises callers. Default `"pooled"`: calls may land on different connections, and
   * `db.transaction()` needs {@link Driver.transaction}.
   */
  readonly connection?: "single" | "pooled"

  /**
   * Run a statement and return every row. Used for SELECT, and for
   * INSERT/UPDATE/DELETE when `RETURNING` was requested.
   */
  query(sql: string, params: readonly unknown[], options?: DriverCallOptions): Promise<Row[]>

  /**
   * Run a statement without fetching rows. Used for plain
   * INSERT/UPDATE/DELETE (no RETURNING), DDL, TCL.
   */
  execute(
    sql: string,
    params: readonly unknown[],
    options?: DriverCallOptions,
  ): Promise<ExecuteResult>

  /**
   * Optional: acquire one connection, begin a transaction with every option of `options` (or
   * reject before sending anything), call `fn` once with a driver bound to that connection,
   * COMMIT when it resolves and ROLLBACK when it rejects, then release the connection. A
   * connection whose COMMIT or ROLLBACK failed, or that had a statement in flight when
   * `options.signal` fired, is destroyed instead of returned to the pool. Without this method
   * `db.transaction()` needs `connection: "single"`.
   */
  transaction?<T>(fn: (tx: Driver) => Promise<T>, options: DriverTransactionOptions): Promise<T>

  /**
   * Optional: acquire one connection, call `fn` with a driver bound to it, and release it when
   * `fn` settles; used by `db.connection()`. Sends no statement of its own.
   */
  pin?<T>(fn: (conn: Driver) => Promise<T>, options: DriverPinOptions): Promise<T>

  /**
   * Optional: row-by-row streaming. When present, sumak's
   * `.stream()` builder method delegates to this — the driver is
   * responsible for pulling rows from the server in batches (pg's
   * `pg-query-stream`, mysql2's `.stream()`, tedious's row events,
   * better-sqlite3's `iterate()`). When absent, `.stream()` falls
   * back to `query()` + a synthetic AsyncIterable that yields the
   * full row set — correct, but loses the memory benefit.
   *
   * Cleanup on early `break`: the iterator's `.return()` is called
   * by the `for await … of` protocol; drivers should release their
   * server-side cursor at that point. Aborting via `options.signal`
   * should also terminate the stream (same cleanup path).
   */
  stream?(sql: string, params: readonly unknown[], options?: DriverCallOptions): AsyncIterable<Row>

  /**
   * Optional: closes the driver's underlying connection / pool. sumak
   * never calls this — it's here so `Driver` can describe the full
   * lifecycle for user code that owns the driver.
   */
  close?(): Promise<void>
}

/**
 * A thrown `DOMException` with `name: "AbortError"`. sumak surfaces
 * this when a query is cancelled via the caller's AbortSignal. Drivers
 * that have their own cancellation error type may reject with it
 * instead; callers should match on `err.name === "AbortError"` for
 * cross-driver portability.
 */
export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError"
}

/**
 * Throw an `AbortError` matching the shape of WHATWG's `DOMException`
 * with `name: "AbortError"`. Used by driver adapters to reject when
 * the caller's signal is already aborted at call time.
 */
export class AbortError extends SumakError {
  readonly code = "SUMAK_RUN_ABORTED"
  constructor(message = "The operation was aborted.", options?: { readonly cause?: unknown }) {
    super(message, options)
    this.name = "AbortError"
  }
}

/**
 * Wrap a driver's in-flight Promise so it rejects with
 * {@link AbortError} the moment the caller's signal fires. If the
 * signal is already aborted at call time, throws synchronously-ish
 * (after one microtask). Drivers with native cancellation layers
 * (mysql2's `conn.destroy()`, mssql's `request.cancel()`) should
 * invoke those from `onAbort` so the server releases locks / open
 * cursors; this helper is a last-resort watchdog that makes
 * cancellation observable to the caller even when the driver has no
 * native path.
 */
export async function withSignal<T>(
  signal: AbortSignal | undefined,
  task: Promise<T>,
  onAbort?: () => void,
): Promise<T> {
  if (!signal) return task
  if (signal.aborted) {
    onAbort?.()
    throw new AbortError()
  }
  return new Promise<T>((resolve, reject) => {
    const handleAbort = (): void => {
      try {
        onAbort?.()
      } finally {
        reject(new AbortError())
      }
    }
    signal.addEventListener("abort", handleAbort, { once: true })
    task.then(
      (value) => {
        signal.removeEventListener("abort", handleAbort)
        resolve(value)
      },
      (err: unknown) => {
        signal.removeEventListener("abort", handleAbort)
        reject(err)
      },
    )
  })
}

/**
 * Convenience — the compiled-query shape a driver consumes. sumak
 * builders produce `CompiledQuery` via `.toSQL()`; the driver layer
 * unpacks it into (sql, params) for the `Driver` call.
 */
export type { CompiledQuery }

// ── Observability — onQuery hook ──────────────────────────────────────

/**
 * The three phases every sumak execute path surfaces to its
 * `onQuery` observer. Logging, tracing, and metrics wrappers subscribe
 * to the lifecycle without having to wrap every builder call
 * individually.
 *
 * - `start` fires right before the driver call is dispatched.
 * - `end` fires on resolve with the wall-clock duration and, for
 *   `query` calls, the number of rows returned.
 * - `error` fires on reject with the duration and the thrown value.
 *
 * `kind` distinguishes the three call modes the execute layer makes:
 * row-returning queries, non-returning executes, and transactional
 * BEGIN/COMMIT/ROLLBACK. Transactions additionally set `txPhase` so
 * an observer can correlate a COMMIT event with the BEGIN that
 * started it.
 */
export type QueryEventKind = "query" | "execute" | "transaction"

/**
 * What a statement does, read from its AST and never from its SQL text. A set operation is
 * `SELECT`, an upsert `INSERT`, and `db.softDelete()` / `db.restore()` are `UPDATE`.
 *
 * ```ts
 * import type { QueryEvent, QueryOperation } from "sumak"
 *
 * const writes: QueryOperation[] = ["INSERT", "UPDATE", "DELETE", "MERGE"]
 * const isWrite = (event: QueryEvent) =>
 *   event.operation !== undefined && writes.includes(event.operation)
 * ```
 */
export type QueryOperation =
  | "SELECT"
  | "INSERT"
  | "UPDATE"
  | "DELETE"
  | "MERGE"
  | "EXPLAIN"
  | "BEGIN"
  | "COMMIT"
  | "ROLLBACK"
  | "SAVEPOINT"
  | "RELEASE"

export interface QueryEventBase {
  readonly kind: QueryEventKind
  /** The text handed to the driver, the label comment included. */
  readonly sql: string
  /** The raw values. A listener that writes them somewhere must hide `sensitiveParams`. */
  readonly params: readonly unknown[]
  /**
   * The positions in `params` a log must hide. Empty when no column of the schema is
   * `.sensitive()`; otherwise every position that is not tied to a column that is not sensitive.
   */
  readonly sensitiveParams: readonly number[]
  /** `"mariadb"` for the MariaDB flavor, else the dialect name. */
  readonly engine: Engine
  /** `undefined` for a raw statement and for a `{ sql, params }` the caller built. */
  readonly operation?: QueryOperation
  /** The table written, or the FROM table of a SELECT. */
  readonly table?: string
  /** Every table the statement names, as sent (`schema.name` when qualified), `table` first. */
  readonly tables: readonly string[]
  /** The `id` of the enclosing transaction's BEGIN event; `undefined` outside a transaction. */
  readonly txId?: number
  /** 0 outside a transaction, 1 in one, and one more in each savepoint. */
  readonly depth: number
  /** Which run of its transaction this is, from 1. */
  readonly attempt: number
  /** The run option `label`, else the name given to `.label()`. */
  readonly label?: string
  /** The reason given to `.crossTenant()`. */
  readonly crossTenantReason?: string
  /**
   * Correlation id set to a monotonic integer per
   * `onQuery({ phase: "start" })`. The matching `end` / `error` event
   * carries the same id so observers can build spans without racing
   * on (sql, params) identity. Transactions use a single id across
   * BEGIN / COMMIT / ROLLBACK so the correlation holds for the whole
   * scope.
   */
  readonly id: number
  /**
   * When `kind === "transaction"`, tags the transactional boundary
   * event: `"begin"` on the BEGIN dispatch, `"commit"` on success,
   * `"rollback"` on a thrown error or abort. Statements run inside
   * the transaction remain `kind: "query" | "execute"`.
   */
  readonly txPhase?: "begin" | "commit" | "rollback"
}

export interface QueryStartEvent extends QueryEventBase {
  readonly phase: "start"
}

export interface QueryEndEvent extends QueryEventBase {
  readonly phase: "end"
  readonly durationMs: number
  /** Row count returned by `driver.query`. Undefined for `execute` / transaction events. */
  readonly rowCount?: number
  /** Rows affected reported by `driver.execute`. Undefined for `query` / transaction events. */
  readonly affected?: number
}

export interface QueryErrorEvent extends QueryEventBase {
  readonly phase: "error"
  readonly durationMs: number
  readonly error: unknown
}

export type QueryEvent = QueryStartEvent | QueryEndEvent | QueryErrorEvent

/**
 * Listener contract for `SumakConfig.onQuery`. Synchronous by design —
 * sumak never awaits it — so a slow observer doesn't become part of
 * the critical path. Observers that need async work (network export,
 * disk logging) should buffer in the handler and flush on their own
 * schedule. What the listener throws, or a promise it returns rejects with,
 * never reaches the query: it goes to `onQueryError`, or once per listener to
 * `console.error`.
 */
export type OnQueryListener = (event: QueryEvent) => void

/**
 * The `onQueryError` option of `sumak()`: receives every error of an `onQuery` listener, a `log`
 * function, or a `debugLogger` sink or filter. `event` is `undefined` for the entry
 * `debugLogger` writes when a statement is compiled.
 *
 * ```ts
 * import { sumak } from "sumak"
 * import type { OnQueryErrorHandler } from "sumak"
 * import { pgDialect } from "sumak/pg"
 *
 * const onQueryError: OnQueryErrorHandler = (error, event) => console.error(event?.id, error)
 * sumak({ dialect: pgDialect(), schema, onQueryError })
 * ```
 */
export type OnQueryErrorHandler = (error: unknown, event: QueryEvent | undefined) => void
