import type { Engine } from "../dialect/types.ts"
import { QueryTimeoutError, SumakError } from "../errors.ts"
import type { CompiledQuery, ParamType, SQLDialect } from "../types.ts"
import type { TransactionSettings } from "./settings.ts"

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
 * What every call that reaches the driver takes: `.many()`, `.one()`, `.first()`, `.exec()`,
 * `.stream()`, the same methods of a compiled query, `db.executeCompiled()` and
 * `db.transaction()`.
 *
 * ```ts
 * import { sumak } from "sumak"
 * import type { RunOptions } from "sumak"
 * import { pgDriver } from "sumak/drivers/pg"
 * import { pgDialect } from "sumak/pg"
 * import { Pool } from "pg"
 *
 * const db = sumak({ dialect: pgDialect(), driver: pgDriver(new Pool()), schema })
 * const options: RunOptions = { timeoutMs: 2000, label: "list users" }
 * const users = await db.selectFrom("users").select("id", "name").many(options)
 * ```
 */
export interface RunOptions {
  /** Aborts the call: it rejects with `AbortError`. */
  signal?: AbortSignal
  /**
   * Milliseconds the call may take, waiting for a connection included; then it rejects with
   * `QueryTimeoutError`. 0 turns `defaults.timeoutMs` off. An integer from 0 to 2147483647.
   */
  timeoutMs?: number
  /**
   * Names this run in query events and timeout errors; wins over the `.label()` of the statement.
   */
  label?: string
}

/**
 * What `.stream()` takes.
 *
 * ```ts
 * import { sumak } from "sumak"
 * import type { StreamOptions } from "sumak"
 * import { pgDriver } from "sumak/drivers/pg"
 * import { pgDialect } from "sumak/pg"
 * import { Pool } from "pg"
 * import Cursor from "pg-cursor"
 *
 * const driver = pgDriver(new Pool(), { cursor: Cursor })
 * const db = sumak({ dialect: pgDialect(), driver, schema })
 * const options: StreamOptions = { batchSize: 500 }
 * for await (const user of db.selectFrom("users").select("id", "name").stream(options)) {
 *   console.log(user.name)
 * }
 * ```
 */
export interface StreamOptions extends RunOptions {
  /** Rows the driver holds at a time. A positive integer; default 100. */
  batchSize?: number
}

/** What sumak passes to {@link Driver.query}, {@link Driver.execute} and {@link Driver.stream}. */
export interface DriverCallOptions extends RunOptions {
  /**
   * Fires when the caller gave up or the time limit passed; sumak runs the clock, so a driver
   * needs no timer of its own. A driver rejects before it touches the client when the signal is
   * already aborted, and does what its `capabilities.cancel` says when it fires later.
   * `withSignal()` does the rejecting.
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
  /** For {@link Driver.stream}: how many rows to ask the server for, or to hold, at a time. */
  readonly batchSize?: number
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
    /**
     * Output columns the schema declares as JSON (MariaDB only, which sends them as text): a client
     * that does not see that they are JSON leaves the text for the driver to parse.
     */
    readonly json?: readonly string[]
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
  /**
   * Session settings for this transaction only, sent as parameters right after BEGIN. PostgreSQL
   * reads one with `current_setting(name, true)`, MySQL with `@name`, SQL Server with
   * `SESSION_CONTEXT(N'name')`; they are gone after COMMIT or ROLLBACK. A name is two lower-case
   * words with a dot. On PostgreSQL a value that was set once reads `''` afterwards, so a policy
   * compares with `nullif(current_setting('app.tenant_id', true), '')`. Not on SQLite.
   *
   * ```ts
   * const mine = await db.transaction((trx) => trx.selectFrom("posts").select("title").many(), {
   *   settings: { "app.tenant_id": 7 },
   * })
   * ```
   */
  readonly settings?: TransactionSettings
}

/**
 * What sumak passes to {@link Driver.transaction}. sumak runs the clock of `timeoutMs`. `settings`
 * is only given to a driver with `capabilities.settings`: it sets them after BEGIN and, where they
 * outlive the transaction, unsets them before it releases the connection, or destroys it.
 */
export interface DriverTransactionOptions extends TransactionOptions, RunOptions {}

export interface DriverPinOptions {
  readonly signal?: AbortSignal
}

/**
 * What sumak passes to {@link Driver.listen}.
 *
 * ```ts
 * import type { Driver } from "sumak"
 *
 * declare const client: {
 *   onNotification(channel: string, take: (payload: string) => void): void
 *   onClose(take: (error: Error) => void): void
 *   query(sql: string): Promise<unknown>
 *   end(): Promise<void>
 * }
 *
 * const listen: Driver["listen"] = async (channel, { onMessage, onLost }) => {
 *   client.onNotification(channel, onMessage)
 *   client.onClose(onLost)
 *   await client.query(`LISTEN "${channel.replaceAll('"', '""')}"`)
 *   return () => client.end()
 * }
 * ```
 */
export interface DriverListenOptions {
  /** Fires when the caller gave up before the server had the `LISTEN`. */
  readonly signal?: AbortSignal
  /** Takes the payload of each notification of the channel, in the order they arrive. */
  readonly onMessage: (payload: string) => void
  /**
   * Takes the client's error when the connection was lost. A client that reconnects by itself calls
   * it too, because the messages sent meanwhile are gone.
   */
  readonly onLost: (error: unknown) => void
}

/** An isolation level of a transaction. */
export type IsolationLevel = NonNullable<TransactionOptions["isolation"]>

/**
 * What a driver can do. sumak refuses what it cannot, with `UnsupportedDriverFeatureError` and
 * before anything is sent, so a driver never has to ignore an option.
 *
 * ```ts
 * import type { DriverCapabilities } from "sumak"
 *
 * const capabilities: DriverCapabilities = {
 *   dialect: "pg",
 *   transactions: "interactive",
 *   savepoints: true,
 *   isolation: ["READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"],
 *   stream: false,
 *   cancel: "local",
 *   namedStatements: false,
 *   settings: false,
 *   copy: false,
 * }
 * ```
 */
export interface DriverCapabilities {
  /** The dialect whose SQL this driver sends; `sumak()` compares it with its `dialect`. */
  readonly dialect: SQLDialect
  /**
   * `"interactive"`: `db.transaction()` works, through {@link Driver.transaction} or, on a
   * `connection: "single"` driver, through BEGIN and COMMIT. `"batch"`: only
   * {@link Driver.batch} is atomic. `"none"`: neither.
   */
  readonly transactions: "interactive" | "batch" | "none"
  /** Whether SAVEPOINT works inside a transaction. */
  readonly savepoints: boolean
  /** The isolation levels a transaction can ask for. */
  readonly isolation: readonly IsolationLevel[]
  /**
   * `"interleaved"`: other statements may run on the connection while a stream is open.
   * `"exclusive"`: they may not. `false`: no {@link Driver.stream}.
   */
  readonly stream: false | "interleaved" | "exclusive"
  /**
   * What a signal does to a statement that was sent. `"server"`: the driver stops it on the
   * database. `"local"`: the call rejects and the statement may still run and commit. `"none"`:
   * the driver cannot stop it, and the call may settle only once it has ended, so `timeoutMs` on a
   * statement is refused.
   */
  readonly cancel: "server" | "local" | "none"
  /** Whether `statementName` keeps a prepared statement on the server. */
  readonly namedStatements: boolean
  /** Whether the driver can set session settings for one transaction. */
  readonly settings: boolean
  /** Whether {@link Driver.copy} is there. */
  readonly copy: boolean
  /** Whether {@link Driver.listen} is there. Default: false */
  readonly listen?: boolean
  /** The most parameters one statement may bind, when the client allows fewer than the database. */
  readonly maxParameters?: number
  /**
   * `"safe"`: the client carries an integer as a JavaScript number, so the driver rejects a
   * parameter past 2^53 with `InvalidParameterError`, and a result with a `bigint()` column that
   * holds one with `ResultDecodeError`. Default `"int64"`: every 64-bit integer is exact.
   */
  readonly integers?: "int64" | "safe"
  /**
   * PostgreSQL only. `true`: the client gives every parameter a type of its own, so the server
   * cannot take it from the column it meets, and sumak casts it to the type of that column:
   * `"id" = $1::uuid`. Default `false`.
   */
  readonly castParams?: boolean
}

/**
 * What a driver read from its client's error. A field it leaves out is read from the error the
 * way node-postgres, mysql2, mssql and better-sqlite3 lay it out.
 *
 * ```ts
 * import type { DriverErrorInfo } from "sumak"
 *
 * const errorInfo = (error: unknown): DriverErrorInfo => {
 *   const e = error as { sqlState?: string; constraintName?: string }
 *   return { nativeCode: e.sqlState, constraint: e.constraintName }
 * }
 * ```
 */
export interface DriverErrorInfo {
  /** A SQLSTATE, a MySQL or SQL Server error number, or a SQLite result code name. */
  readonly nativeCode?: string | number | undefined
  readonly constraint?: string | undefined
  readonly table?: string | undefined
  readonly column?: string | undefined
  /** The position, from 0, of the statement of a {@link Driver.batch} that failed. */
  readonly batchIndex?: number | undefined
}

/** One statement of {@link Driver.batch}. */
export interface BatchStatement {
  readonly sql: string
  readonly params: readonly unknown[]
  /** Whether the result of this statement is its rows rather than an {@link ExecuteResult}. */
  readonly returnsRows: boolean
  /** As in {@link DriverCallOptions}. */
  readonly paramTypes?: DriverCallOptions["paramTypes"]
  /** As in {@link DriverCallOptions}. */
  readonly hints?: DriverCallOptions["hints"]
}

/** The rows of a statement with `returnsRows`, an {@link ExecuteResult} of any other. */
export type BatchResult = Row[] | ExecuteResult

/** What `db.batch()` takes, and what sumak passes to {@link Driver.batch}. */
export interface BatchOptions
  extends RunOptions, Pick<TransactionOptions, "isolation" | "readOnly" | "deferrable"> {}

/**
 * The contract between sumak and a database client. sumak never imports a client: an adapter of
 * `sumak/drivers/*` or your own object provides this interface.
 *
 * ```ts
 * import type { Driver } from "sumak"
 *
 * type Query = (sql: string, params: unknown[]) => Promise<Record<string, unknown>[]>
 *
 * export function myDriver(query: Query): Driver {
 *   return {
 *     name: "myDriver",
 *     connection: "single",
 *     capabilities: {
 *       dialect: "pg",
 *       transactions: "interactive",
 *       savepoints: true,
 *       isolation: ["READ COMMITTED", "SERIALIZABLE"],
 *       stream: false,
 *       cancel: "none",
 *       namedStatements: false,
 *       settings: false,
 *       copy: false,
 *     },
 *     query: (sql, params) => query(sql, [...params]),
 *     async execute(sql, params) {
 *       return { affected: (await query(sql, [...params])).length }
 *     },
 *   }
 * }
 * ```
 *
 * A driver rejects with the client's own error, unchanged; sumak turns it into a `DbError` whose
 * `cause` is that error.
 */
export interface Driver {
  /** What the driver can do; `sumak()` checks it against the dialect and the methods below. */
  readonly capabilities: DriverCapabilities

  /** The factory's name, used in messages: `"pgDriver"`. */
  readonly name?: string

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
   * `fn` settles; used by `db.connection()`. Sends no statement of its own. A transaction on the
   * connection goes through the bound driver's own {@link Driver.transaction} when it has one;
   * otherwise sumak sends BEGIN and COMMIT.
   */
  pin?<T>(fn: (conn: Driver) => Promise<T>, options: DriverPinOptions): Promise<T>

  /**
   * Optional: row-by-row streaming for `.stream()`, declared by `capabilities.stream`. The
   * driver pulls rows from the server in batches. A `break` in the consumer calls the iterator's
   * `return()`, which frees the cursor; `options.signal` ends the iteration the same way.
   * `options.batchSize` is always set.
   */
  stream?(sql: string, params: readonly unknown[], options?: DriverCallOptions): AsyncIterable<Row>

  /**
   * Optional: runs every statement or none, and returns one result per statement in order.
   * Needed by `capabilities.transactions: "batch"`.
   */
  batch?(
    statements: readonly BatchStatement[],
    options?: BatchOptions,
  ): Promise<readonly BatchResult[]>

  /**
   * Optional: sends `chunks` as the data of a `COPY … FROM STDIN` and resolves the number of
   * rows. Needed by `capabilities.copy`.
   */
  copy?(sql: string, chunks: AsyncIterable<string>, options?: DriverCallOptions): Promise<number>

  /**
   * Optional: sends `LISTEN` for `channel`, which the driver quotes, on a connection that stays
   * open, and resolves once the server has it. The function it resolves with ends the subscription
   * and frees the connection; sumak calls it once, also after `onLost`. Used by `db.listen()` and
   * declared by `capabilities.listen`.
   */
  listen?(channel: string, options: DriverListenOptions): Promise<() => Promise<void>>

  /** Optional: reads the client's error, when its fields are not where sumak looks for them. */
  errorInfo?(error: unknown): DriverErrorInfo

  /**
   * Optional: closes the client the driver was given. `db.close()` calls it once, whatever the
   * number of instances built on the driver.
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

/** What a call rejects with once `signal` has fired: the time limit's error, or an `AbortError`. */
export function abortError(signal: AbortSignal): AbortError | QueryTimeoutError {
  const reason: unknown = signal.reason
  return reason instanceof QueryTimeoutError ? reason : new AbortError(undefined, { cause: reason })
}

/**
 * Wrap a driver's in-flight Promise so it rejects with
 * {@link AbortError} (or `QueryTimeoutError`, when sumak's time limit fired it) the moment the
 * signal fires. If the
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
    task.catch(() => {})
    onAbort?.()
    throw abortError(signal)
  }
  return new Promise<T>((resolve, reject) => {
    const handleAbort = (): void => {
      try {
        onAbort?.()
      } finally {
        reject(abortError(signal))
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
 * `SELECT`, an upsert `INSERT`, `db.softDelete()` / `db.restore()` are `UPDATE`, and
 * `db.copyInto()` is `COPY` where it uses one, else `INSERT`.
 *
 * ```ts
 * import type { QueryEvent, QueryOperation } from "sumak"
 *
 * const writes: QueryOperation[] = ["INSERT", "UPDATE", "DELETE", "MERGE", "COPY"]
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
  | "COPY"
  | "EXPLAIN"
  | "BEGIN"
  | "COMMIT"
  | "ROLLBACK"
  | "SAVEPOINT"
  | "RELEASE"

/**
 * The server a statement of `withReplicas()` goes to: the primary, or a replica by its place in
 * the list.
 *
 * ```ts
 * import type { QueryEvent, QueryTarget } from "sumak"
 *
 * const reads = new Map<QueryTarget, number>()
 * const onQuery = ({ phase, target }: QueryEvent) => {
 *   if (phase === "end" && target) reads.set(target, (reads.get(target) ?? 0) + 1)
 * }
 * ```
 */
export type QueryTarget = "primary" | `replica:${number}`

export interface QueryEventBase {
  readonly kind: QueryEventKind
  /** The server the statement goes to; `undefined` unless the instance came from `withReplicas()`. */
  readonly target?: QueryTarget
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
  /** What `db.withContext()` was given, the same object. */
  readonly context?: unknown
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
   *
   * `"after-commit"` and `"after-rollback"` tag the `error` event of a `trx.afterCommit()` or
   * `trx.afterRollback()` callback that threw. It has an `id` of its own, no `start` event and an
   * empty `sql`; `txId` names the transaction.
   */
  readonly txPhase?: "begin" | "commit" | "rollback" | "after-commit" | "after-rollback"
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
