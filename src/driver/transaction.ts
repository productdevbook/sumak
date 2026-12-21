import type { BeginNode, TclNode } from "../ast/tcl-nodes.ts"
import {
  SumakError,
  UnsupportedDialectFeatureError,
  TransactionNotSupportedError,
  NestedTransactionOptionsError,
  ConnectionNotSupportedError,
} from "../errors.ts"
import { TclPrinter } from "../printer/tcl.ts"
import type { SQLDialect } from "../types.ts"
import { assertInteractive, assertSavepoints, assertSettings } from "./capabilities.ts"
import { allocQueryEventId, runExecute } from "./execute.ts"
import type { RunContext } from "./execute.ts"
import { assertTimeout, now, startLimit } from "./limit.ts"
import type { Limit } from "./limit.ts"
import { Scope, runScoped, untilSettled, withDriverLock } from "./scope.ts"
import type { TxRun } from "./scope.ts"
import { StatementInfo, assertLabel, describeStatement } from "./statement.ts"
import { abortError } from "./types.ts"
import type { Driver, QueryEventBase, RunOptions, TransactionOptions } from "./types.ts"
import { atCaller, callSite, wrapDriverError } from "./wrap-error.ts"
import type { CallSite } from "./wrap-error.ts"

export type { TransactionOptions } from "./types.ts"

/**
 * Refuse an option the dialect cannot honour. `false` and `undefined` ask for the default and
 * pass everywhere.
 */
export function assertTransactionOptions(dialect: SQLDialect, options: TransactionOptions): void {
  const refuse = (feature: string): never => {
    throw new UnsupportedDialectFeatureError(dialect, `transaction option ${feature}`)
  }
  if (options.isolation !== undefined) {
    if (dialect === "sqlite") refuse('"isolation"')
    if (options.isolation === "SNAPSHOT" && dialect !== "mssql") refuse('isolation: "SNAPSHOT"')
  }
  if (options.readOnly === true && (dialect === "sqlite" || dialect === "mssql"))
    refuse('"readOnly"')
  if (options.deferrable === true && dialect !== "pg") refuse('"deferrable"')
  if (options.consistentSnapshot === true && dialect !== "mysql") refuse('"consistentSnapshot"')
  if (options.locking !== undefined && dialect !== "sqlite") refuse('"locking"')
}

/** The statements that begin a transaction with `options`, in the order they are sent. */
export function beginStatements(dialect: SQLDialect, options: TransactionOptions): string[] {
  assertTransactionOptions(dialect, options)
  const printer = new TclPrinter(dialect)
  const out: string[] = []
  const begin: BeginNode = { type: "tcl_begin" }
  if (options.isolation !== undefined) {
    if (dialect === "mysql" || dialect === "mssql") {
      out.push(printer.print({ type: "tcl_set_transaction", isolation: options.isolation }).sql)
    } else begin.isolation = options.isolation
  }
  if (options.readOnly !== undefined && (dialect === "pg" || dialect === "mysql")) {
    begin.access = options.readOnly ? "READ ONLY" : "READ WRITE"
  }
  if (options.deferrable) begin.deferrable = true
  if (options.consistentSnapshot) begin.consistentSnapshot = true
  if (dialect === "sqlite") begin.locking = options.locking ?? "IMMEDIATE"
  out.push(printer.print(begin).sql)
  return out
}

/** SQL Server keeps `SET TRANSACTION ISOLATION LEVEL` for the session; this puts the default back. */
export function isolationReset(
  dialect: SQLDialect,
  options: TransactionOptions,
): string | undefined {
  return dialect === "mssql" && options.isolation !== undefined
    ? "SET TRANSACTION ISOLATION LEVEL READ COMMITTED"
    : undefined
}

/**
 * Keep the callback's error as it was thrown; an `Error` that can take it gets the ROLLBACK
 * failure on `rollbackError`.
 */
export function attachRollbackError(error: unknown, rollbackError: unknown): void {
  if (!(error instanceof Error) || Object.isFrozen(error)) return
  try {
    ;(error as Error & { rollbackError?: unknown }).rollbackError = rollbackError
  } catch {
    // A sealed or proxied error keeps its own shape.
  }
}

function pickTransactionOptions(options: TransactionOptions): TransactionOptions {
  const out: { -readonly [K in keyof TransactionOptions]: TransactionOptions[K] } = {}
  if (options.isolation !== undefined) out.isolation = options.isolation
  if (options.readOnly !== undefined) out.readOnly = options.readOnly
  if (options.deferrable !== undefined) out.deferrable = options.deferrable
  if (options.consistentSnapshot !== undefined) out.consistentSnapshot = options.consistentSnapshot
  if (options.locking !== undefined) out.locking = options.locking
  return out
}

const RAW_ERRORS = { errors: { wrapDriverErrors: false } } as RunContext

/**
 * Run `fn` inside a transaction on a bare driver, by the rules of {@link runTransaction}. Used by
 * the live-schema readers, which hold a driver rather than an instance and read with it directly,
 * so an error is the client's own on both ways.
 */
export async function runInTransaction<T>(
  driver: Driver,
  dialect: SQLDialect,
  fn: (tx: Driver) => Promise<T>,
): Promise<T> {
  return runTransaction({
    driver,
    pin: undefined,
    dialect,
    options: {},
    context: RAW_ERRORS,
    fn: (scope) => fn(scope.facade),
  })
}

/**
 * Wrap a transaction in begin / commit / rollback observability events with one id. Statements
 * inside it keep their own events, and carry that id as `txId`.
 */
async function runWithTxEvents<T>(
  context: RunContext | undefined,
  label: string | undefined,
  run: (tx: TxRun) => Promise<T>,
): Promise<T> {
  const tx: TxRun = { id: allocQueryEventId(), attempt: 1 }
  const emit = context?.emit
  if (context === undefined || emit === undefined) return run(tx)
  const base: Omit<QueryEventBase, "sql" | "operation"> = {
    kind: "transaction",
    params: [],
    sensitiveParams: [],
    engine: context.engine,
    tables: [],
    txId: tx.id,
    depth: context.depth + 1,
    attempt: tx.attempt,
    label,
    id: tx.id,
  }
  const start = now()
  emit({ ...base, phase: "start", sql: "BEGIN", operation: "BEGIN", txPhase: "begin" })
  let result: T
  try {
    result = await run(tx)
  } catch (error) {
    emit({
      ...base,
      phase: "error",
      sql: "ROLLBACK",
      operation: "ROLLBACK",
      txPhase: "rollback",
      durationMs: now() - start,
      error,
    })
    throw error
  }
  emit({
    ...base,
    phase: "end",
    sql: "COMMIT",
    operation: "COMMIT",
    txPhase: "commit",
    durationMs: now() - start,
  })
  return result
}

/** One top-level transaction: what both ways of running it need. */
interface Run<T> {
  /** The driver that declares the capabilities. */
  readonly root: Driver
  readonly dialect: SQLDialect
  readonly options: TransactionOptions
  readonly timeoutMs: number
  readonly limit: Limit
  readonly context: RunContext | undefined
  readonly site: CallSite | undefined
  readonly tx: TxRun
  readonly fn: (scope: Scope) => Promise<T>
  /** Called once the outcome is decided; from then on the signal and the clock are ignored. */
  readonly settled: () => void
}

/** The error of a statement the transaction itself needed: BEGIN, COMMIT or ROLLBACK. */
function boundaryError(run: Run<unknown>, cause: unknown, sql: string): unknown {
  const { root: driver, context, site } = run
  return atCaller(wrapDriverError(cause, { driver, context, sql, params: [] }), site)
}

/** Runs the callback on `conn` and settles as the transaction has to: commit or roll back. */
function inside<T>(run: Run<T>, conn: Driver, parent?: Scope): { scope: Scope; done: Promise<T> } {
  const { root, context, limit, tx, dialect, timeoutMs } = run
  const scope = new Scope({
    kind: "transaction",
    depth: (parent?.depth ?? 0) + 1,
    driver: conn,
    root,
    context,
    parent,
    limit,
    tx,
  })
  const body = async (): Promise<T> => {
    // A backstop for a client that dies: the server then gives up on each statement by itself.
    if (dialect === "pg" && timeoutMs > 0) {
      await scope.facade.execute(`SET LOCAL statement_timeout = ${timeoutMs}`, [])
    }
    return run.fn(scope)
  }
  return { scope, done: runScoped(scope, body, run.settled) }
}

/** The ROLLBACK after a failure that ended the transaction on the server has nothing to say. */
function forgetRollbackError(error: unknown): void {
  if (error instanceof Error && !Object.isFrozen(error)) {
    delete (error as Error & { rollbackError?: unknown }).rollbackError
  }
}

/**
 * BEGIN, the callback and COMMIT or ROLLBACK, all sent by sumak through `driver.execute`. Only
 * sound when every call reaches one connection.
 */
async function beginCommit<T>(run: Run<T>, driver: Driver, parent?: Scope): Promise<T> {
  const { dialect, options } = run
  const { signal } = run.limit
  if (signal?.aborted) throw abortError(signal)
  const printer = new TclPrinter(dialect)
  const send = async (sql: string): Promise<void> => {
    try {
      await driver.execute(sql, [])
    } catch (cause) {
      throw boundaryError(run, cause, sql)
    }
  }
  const end = (node: TclNode): Promise<void> => send(printer.print(node).sql)
  const reset = async (): Promise<void> => {
    const sql = isolationReset(dialect, options)
    if (!sql) return
    try {
      await send(sql)
    } catch {
      // The transaction has ended either way; a broken session fails its next statement.
    }
  }
  const rollbackQuietly = async (): Promise<void> => {
    try {
      await end({ type: "tcl_rollback" })
    } catch {
      // Nothing was asked of this transaction yet.
    }
  }

  for (const sql of beginStatements(dialect, options)) await send(sql)
  if (signal?.aborted) {
    await rollbackQuietly()
    await reset()
    throw abortError(signal)
  }
  const { scope, done } = inside(run, driver, parent)
  let value: T
  try {
    value = await done
  } catch (err) {
    if (scope.ended) await rollbackQuietly()
    else {
      try {
        await end({ type: "tcl_rollback" })
      } catch (rollbackError) {
        attachRollbackError(err, rollbackError)
      }
    }
    await reset()
    throw err
  }
  try {
    await end({ type: "tcl_commit" })
  } catch (err) {
    await rollbackQuietly()
    await reset()
    throw err
  }
  await reset()
  return value
}

/** The transaction through `driver.transaction()`, which sends BEGIN, COMMIT and ROLLBACK itself. */
async function throughDriver<T>(
  run: Run<T>,
  driver: Driver & Required<Pick<Driver, "transaction">>,
  given: RunOptions,
): Promise<T> {
  const { dialect, options, limit, timeoutMs } = run
  let scope: Scope | undefined
  let thrown: { error: unknown } | undefined
  const { signal } = limit
  try {
    return await driver.transaction(
      async (conn) => {
        const started = inside(run, conn)
        scope = started.scope
        try {
          return await started.done
        } catch (error) {
          thrown = { error }
          throw error
        }
      },
      {
        ...options,
        ...(signal ? { signal } : {}),
        ...(timeoutMs > 0 ? { timeoutMs } : {}),
        ...(given.label === undefined ? {} : { label: given.label }),
      },
    )
  } catch (cause) {
    const printer = new TclPrinter(dialect)
    if (thrown) {
      const { error } = thrown
      if (scope?.ended) forgetRollbackError(error)
      else wrapRollbackError(run, error, printer.print({ type: "tcl_rollback" }).sql)
      throw error
    }
    throw boundaryError(
      run,
      cause,
      scope === undefined
        ? beginStatements(dialect, options).at(-1)!
        : printer.print({ type: "tcl_commit" }).sql,
    )
  }
}

function wrapRollbackError(run: Run<unknown>, error: unknown, sql: string): void {
  if (!(error instanceof Error)) return
  const { rollbackError } = error as Error & { rollbackError?: unknown }
  if (rollbackError === undefined || rollbackError instanceof SumakError) return
  attachRollbackError(error, boundaryError(run, rollbackError, sql))
}

/**
 * `db.transaction()` at depth 0, or on a pinned instance (`pin`). Options are checked against the
 * dialect and the driver before anything is acquired; a pooled driver without `transaction()` is
 * refused.
 */
export async function runTransaction<T>(args: {
  driver: Driver
  pin: Scope | undefined
  dialect: SQLDialect
  options: TransactionOptions & RunOptions
  context: RunContext | undefined
  fn: (scope: Scope) => Promise<T>
}): Promise<T> {
  const { driver, pin, dialect, context, fn } = args
  const site = callSite(context, runTransaction)
  const { signal, label, timeoutMs = 0 } = args.options
  const options = pickTransactionOptions(args.options)
  if (signal?.aborted) throw abortError(signal)
  assertTimeout(timeoutMs)
  if (label !== undefined) assertLabel(label)
  const root = pin ? pin.root : driver
  assertTransactionOptions(dialect, options)
  assertInteractive(root, options.isolation)
  if ((args.options as { settings?: unknown }).settings !== undefined) assertSettings(root)
  if (pin) pin.check()
  else if (!driver.transaction && driver.connection !== "single") {
    throw new TransactionNotSupportedError()
  }

  const limit = startLimit({ signal, timeoutMs, label, scope: "transaction" })
  const inner = (settled: () => void, tx: TxRun): Promise<T> => {
    const run: Run<T> = {
      root,
      dialect,
      options,
      timeoutMs,
      limit,
      context,
      site,
      tx,
      fn,
      settled: () => {
        limit.pause()
        settled()
      },
    }
    if (pin) return pin.hold(() => beginCommit(run, pin.driver, pin))
    return withDriverLock(driver, limit.signal, () =>
      driver.transaction
        ? throughDriver(run, driver as Driver & Required<Pick<Driver, "transaction">>, args.options)
        : beginCommit(run, driver),
    )
  }
  try {
    return await runWithTxEvents(context, label, (tx) =>
      untilSettled(limit.signal, (settled) => inner(settled, tx)),
    )
  } finally {
    limit.dispose()
  }
}

/** `trx.transaction(fn)` inside a transaction: a savepoint on the transaction's connection. */
export async function runSavepoint<T>(
  parent: Scope,
  dialect: SQLDialect,
  options: object,
  context: RunContext,
  fn: (scope: Scope) => Promise<T>,
): Promise<T> {
  parent.check()
  if (Object.values(options).some((v) => v !== undefined)) {
    throw new NestedTransactionOptionsError()
  }
  assertSavepoints(parent.root)
  const name = `sumak_sp_${parent.depth}`
  const printer = new TclPrinter(dialect)
  const send = (node: TclNode): Promise<unknown> =>
    runExecute(
      parent.direct,
      describeStatement(printer.print(node), new StatementInfo(node)),
      undefined,
      { ...context, timeoutMs: undefined },
    )
  return parent.hold(async () => {
    await send({ type: "tcl_savepoint", name })
    const child = new Scope({
      kind: "savepoint",
      depth: parent.depth + 1,
      driver: parent.driver,
      root: parent.root,
      context,
      parent,
    })
    try {
      const value = await runScoped(child, () => fn(child))
      if (dialect !== "mssql") await send({ type: "tcl_release_savepoint", name })
      return value
    } catch (err) {
      if (!parent.isAborted() && !parent.ended) {
        try {
          await send({ type: "tcl_rollback", toSavepoint: name })
        } catch (rollbackError) {
          attachRollbackError(err, rollbackError)
          parent.markFailed(err)
        }
      }
      throw err
    }
  })
}

/** `db.connection(fn)`: one connection for the whole callback, without a transaction. */
export async function runPinned<T>(
  driver: Driver,
  signal: AbortSignal | undefined,
  context: RunContext,
  fn: (scope: Scope) => Promise<T>,
): Promise<T> {
  const site = callSite(context, runPinned)
  if (signal?.aborted) throw abortError(signal)
  if (!driver.pin && driver.connection !== "single") {
    throw new ConnectionNotSupportedError(
      'this driver cannot pin a connection; implement Driver.pin() or declare connection: "single"',
    )
  }
  const limit = startLimit({ signal, timeoutMs: 0, label: undefined, scope: "statement" })
  let thrown: { error: unknown } | undefined
  const run = async (settled: () => void): Promise<T> => {
    const scoped = async (conn: Driver): Promise<T> => {
      const scope = new Scope({ kind: "pin", depth: 0, driver: conn, root: driver, context, limit })
      try {
        return await runScoped(scope, () => fn(scope), settled)
      } catch (error) {
        thrown = { error }
        throw error
      }
    }
    if (!driver.pin) return scoped(driver)
    try {
      return await driver.pin(scoped, signal ? { signal } : {})
    } catch (cause) {
      if (thrown) throw thrown.error
      throw atCaller(wrapDriverError(cause, { driver, context, sql: "", params: [], signal }), site)
    }
  }
  return untilSettled(signal, (settled) => withDriverLock(driver, signal, () => run(settled)))
}
