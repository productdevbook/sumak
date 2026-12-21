import type { BeginNode, TclNode } from "../ast/tcl-nodes.ts"
import {
  UnsupportedDialectFeatureError,
  TransactionNotSupportedError,
  NestedTransactionOptionsError,
  ConnectionNotSupportedError,
} from "../errors.ts"
import { TclPrinter } from "../printer/tcl.ts"
import type { SQLDialect } from "../types.ts"
import { allocQueryEventId, now, runExecute } from "./execute.ts"
import type { RunContext } from "./execute.ts"
import { Scope, runScoped, untilSettled, withDriverLock } from "./scope.ts"
import type { TxRun } from "./scope.ts"
import { StatementInfo, assertLabel, describeStatement } from "./statement.ts"
import { AbortError } from "./types.ts"
import type { Driver, QueryEventBase, TransactionOptions } from "./types.ts"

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

/**
 * Run `fn` inside a transaction on a bare driver, by the rules of {@link runTransaction}. Used by
 * the live-schema readers, which hold a driver rather than an instance.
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
    context: undefined,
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

/**
 * BEGIN, the callback and COMMIT or ROLLBACK, all sent by sumak through `driver.execute`. Only
 * sound when every call reaches one connection.
 */
async function beginCommit<T>(
  driver: Driver,
  dialect: SQLDialect,
  options: TransactionOptions,
  signal: AbortSignal | undefined,
  parent: Scope | undefined,
  tx: TxRun,
  fn: (scope: Scope) => Promise<T>,
  settled: () => void,
): Promise<T> {
  if (signal?.aborted) throw new AbortError()
  const printer = new TclPrinter(dialect)
  const send = (sql: string): Promise<unknown> => driver.execute(sql, [])
  const end = (node: TclNode): Promise<unknown> => send(printer.print(node).sql)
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
    throw new AbortError()
  }
  const scope = new Scope("transaction", (parent?.depth ?? 0) + 1, driver, parent, signal, tx)
  let value: T
  try {
    value = await runScoped(scope, () => fn(scope), settled)
  } catch (err) {
    try {
      await end({ type: "tcl_rollback" })
    } catch (rollbackError) {
      attachRollbackError(err, rollbackError)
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

/**
 * `db.transaction()` at depth 0, or on a pinned instance (`pin`). Options are checked against the
 * dialect before anything is acquired; a pooled driver without `transaction()` is refused.
 */
export async function runTransaction<T>(args: {
  driver: Driver
  pin: Scope | undefined
  dialect: SQLDialect
  options: TransactionOptions & { readonly signal?: AbortSignal; readonly label?: string }
  context: RunContext | undefined
  fn: (scope: Scope) => Promise<T>
}): Promise<T> {
  const { driver, pin, dialect, fn } = args
  const signal = args.options.signal
  const options = pickTransactionOptions(args.options)
  if (signal?.aborted) throw new AbortError()
  assertTransactionOptions(dialect, options)
  const { label } = args.options
  if (label !== undefined) assertLabel(label)

  let inner: (settled: () => void, tx: TxRun) => Promise<T>
  if (pin) {
    pin.check()
    inner = (settled, tx) =>
      pin.hold(() => beginCommit(pin.driver, dialect, options, signal, pin, tx, fn, settled))
  } else if (driver.transaction) {
    inner = (settled, tx) =>
      withDriverLock(driver, signal, () =>
        driver.transaction!(
          async (conn) => {
            const scope = new Scope("transaction", 1, conn, undefined, signal, tx)
            return runScoped(scope, () => fn(scope), settled)
          },
          signal ? { ...options, signal } : options,
        ),
      )
  } else if (driver.connection === "single") {
    inner = (settled, tx) =>
      withDriverLock(driver, signal, () =>
        beginCommit(driver, dialect, options, signal, undefined, tx, fn, settled),
      )
  } else {
    throw new TransactionNotSupportedError()
  }
  return runWithTxEvents(args.context, label, (tx) =>
    untilSettled(signal, (settled) => inner(settled, tx)),
  )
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
  const name = `sumak_sp_${parent.depth}`
  const printer = new TclPrinter(dialect)
  const send = (node: TclNode): Promise<unknown> =>
    runExecute(
      parent.driver,
      describeStatement(printer.print(node), new StatementInfo(node)),
      undefined,
      context,
    )
  return parent.hold(async () => {
    await send({ type: "tcl_savepoint", name })
    const child = new Scope("savepoint", parent.depth + 1, parent.driver, parent)
    try {
      const value = await runScoped(child, () => fn(child))
      if (dialect !== "mssql") await send({ type: "tcl_release_savepoint", name })
      return value
    } catch (err) {
      if (!parent.isAborted()) {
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
  fn: (scope: Scope) => Promise<T>,
): Promise<T> {
  if (signal?.aborted) throw new AbortError()
  if (!driver.pin && driver.connection !== "single") {
    throw new ConnectionNotSupportedError(
      'this driver cannot pin a connection; implement Driver.pin() or declare connection: "single"',
    )
  }
  return untilSettled(signal, (settled) => {
    const scoped = async (conn: Driver): Promise<T> => {
      const scope = new Scope("pin", 0, conn, undefined, signal)
      return runScoped(scope, () => fn(scope), settled)
    }
    return withDriverLock(driver, signal, () =>
      driver.pin ? driver.pin(scoped, signal ? { signal } : {}) : scoped(driver),
    )
  })
}
