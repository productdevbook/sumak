import type { ASTNode, SelectNode } from "../ast/nodes.ts"
import type { Engine } from "../dialect/types.ts"
import { InvalidArgumentError, SumakError } from "../errors.ts"
import type { ResultContext } from "../plugin/types.ts"
import type { CompiledQuery } from "../types.ts"
import { echo, cutSql } from "../utils/quote.ts"
import type { StatementCall } from "./batch.ts"
import { assertStreams, assertTimeouts } from "./capabilities.ts"
import { assertTimeout, now, startLimit } from "./limit.ts"
import type { Limit } from "./limit.ts"
import { applyResultPlan } from "./result-plan.ts"
import type { NestedPlan, ResultPlan } from "./result-plan.ts"
import type { OutputSources } from "./result-sources.ts"
import {
  assertLabel,
  positions,
  statementInfoOf,
  statementNameOf,
  withLabelComment,
} from "./statement.ts"
import type {
  BatchOptions,
  Driver,
  DriverCallOptions,
  ExecuteResult,
  QueryEvent,
  QueryEventBase,
  QueryEventKind,
  QueryTarget,
  Row,
  RunOptions,
  StreamOptions,
} from "./types.ts"
import { atCaller, callSite, wrapDriverError } from "./wrap-error.ts"
import type { CallSite, ErrorOptions } from "./wrap-error.ts"

/**
 * Minimal surface a builder needs to execute. Lets builders call into
 * their parent `Sumak` without importing the class itself (circular).
 *
 * `transformResult` takes an optional {@link ResultContext} so
 * enricher plugins (issue #90, RLS tagging, masking) can see which
 * query produced the rows. Builders derive the context from the AST
 * they just compiled and pass it through.
 *
 * `runContext` is what the `runQuery` / `runExecute` helpers below
 * need to emit start / end / error events around the driver call.
 */
export interface SumakExecutor {
  driver(): Driver
  driverOrNull(): Driver | undefined
  transformResult(rows: Row[], ctx?: ResultContext): Row[]
  /** What decoding the rows of `node` needs; `undefined` when its rows pass through. */
  resultPlan?(node: ASTNode): ResultPlan | undefined
  /** Runs the per-row result plugins on the rows inside the nested columns, in place. */
  transformNested?(
    rows: Row[],
    nested: readonly NestedPlan[],
    sources: OutputSources | undefined,
  ): void
  /** Which columns each output of `node` reads; `undefined` unless a plugin needs it. */
  outputSources?(node: ASTNode): OutputSources | undefined
  /** `false` while `transformResult` returns the rows as they are. */
  readsResults?(): boolean
  /** Throws when a result plugin cannot run on rows one at a time. */
  assertStreamable?(): void
  runContext?(): RunContext
  /** Runs every call or none, and returns their results in order. */
  runAll?(calls: readonly StatementCall[], options?: BatchOptions): Promise<unknown[]>
}

/** What an instance adds to the statements it runs: their events and the label comment. */
export interface RunContext {
  /** Calls every listener; never throws. `undefined` when there is none. */
  readonly emit: ((event: QueryEvent) => void) | undefined
  readonly engine: Engine
  readonly target?: QueryTarget | undefined
  readonly sqlComments: boolean
  /** The schema has a sensitive column, so a parameter nothing is known about is hidden. */
  readonly hidesParams: boolean
  readonly txId: number | undefined
  readonly depth: number
  readonly attempt: number
  /** What `db.withContext()` was given. */
  readonly context?: unknown
  /** The time limit of a statement that has none of its own; 0 or `undefined` for no limit. */
  readonly timeoutMs?: number | undefined
  readonly errors?: ErrorOptions | undefined
  /** The schema's keys for column names of `table` in the database. */
  readonly columnKeys?: (table: string, columns: readonly string[]) => readonly string[]
}

export type { ASTNode, RunOptions, StreamOptions }

/**
 * What `.one()` throws when the statement did not return exactly one row:
 * {@link NotFoundError} for none, {@link TooManyRowsError} for more.
 */
export abstract class UnexpectedRowCountError extends SumakError {
  /** Rows the statement returned. */
  readonly rowCount: number
  /** The statement text with placeholders and no parameter values. */
  readonly sql: string
  constructor(message: string, rowCount: number, sql: string) {
    super(message)
    this.name = "UnexpectedRowCountError"
    this.rowCount = rowCount
    this.sql = sql
  }
}

export class NotFoundError extends UnexpectedRowCountError {
  readonly code = "SUMAK_ROW_NOT_FOUND"
  declare readonly rowCount: 0
  constructor(sql: string) {
    super(
      `.one() found 0 rows for: ${cutSql(sql)}. Use .first() if the row may be missing.`,
      0,
      sql,
    )
    this.name = "NotFoundError"
  }
}

export class TooManyRowsError extends UnexpectedRowCountError {
  readonly code = "SUMAK_ROW_TOO_MANY"
  constructor(rowCount: number, sql: string) {
    super(
      `.one() found ${rowCount} rows for: ${cutSql(sql)}. Add .where() or .limit(1), or use .first() to take the first row.`,
      rowCount,
      sql,
    )
    this.name = "TooManyRowsError"
  }
}

/**
 * The statement a row-limited read sends: a SELECT with no LIMIT and no set operation gets
 * `LIMIT n`; anything else is returned as it is.
 */
export function bounded(ast: ASTNode, n: number): ASTNode {
  if (ast.type !== "select") return ast
  const select = ast as SelectNode
  if (select.limit !== undefined || select.setOp !== undefined) return ast
  return Object.freeze({
    ...select,
    limit: Object.freeze({ type: "literal", value: n }),
  }) as ASTNode
}

export interface OneOptions extends RunOptions {
  /** Returns what `.one()` throws instead of {@link NotFoundError} / {@link TooManyRowsError}. */
  error?: (found: { rowCount: number; sql: string }) => unknown
}

/**
 * Thrown when a builder asks for execution but the containing `Sumak`
 * instance was constructed without a `driver`. sumak can still build
 * and compile SQL without a driver — `.execute()` et al. need one.
 */
export class MissingDriverError extends SumakError {
  readonly code = "SUMAK_DRIVER_MISSING"
  constructor() {
    super(
      "No driver configured. Pass `driver` to `sumak({ dialect, driver, schema })` " +
        "before calling .one() / .many() / .first() / .exec().",
    )
    this.name = "MissingDriverError"
  }
}

/**
 * Apply `.transformResult` plugins and hooks to a row set, returning
 * the transformed rows. Kept separate from the driver call so a
 * transactional helper can decide when to apply transforms.
 */
export interface RowTransformer {
  (rows: Row[]): Row[]
  /** Passed to the driver with the query. */
  hints?: DriverCallOptions["hints"]
}

/**
 * Monotonic correlation-id source for {@link QueryEvent.id}. Scoped to
 * the module so every Sumak instance shares a single counter — ids are
 * only ever compared within a single listener's lifetime, so cross-db
 * collisions don't matter.
 */
let nextEventId = 1

/** Allocate a new correlation id for a `start` event. @internal */
export function allocQueryEventId(): number {
  return nextEventId++
}

interface Sent {
  readonly sql: string
  readonly label: string | undefined
  readonly call: DriverCallOptions | undefined
  readonly limit: Limit
}

/** The text `query` is sent as and the label it runs under. */
export function labelled(
  query: CompiledQuery,
  own: string | undefined,
  context: RunContext | undefined,
): Pick<Sent, "sql" | "label"> {
  const label = own ?? statementInfoOf(query)?.label
  if (label === undefined) return { sql: query.sql, label }
  assertLabel(label)
  return { sql: context?.sqlComments ? withLabelComment(query.sql, label) : query.sql, label }
}

/** The text and the options that reach the driver, with the clock of the call already running. */
function sent(
  driver: Driver,
  query: CompiledQuery,
  options: DriverCallOptions | undefined,
  context: RunContext | undefined,
  hints?: DriverCallOptions["hints"],
): Sent {
  assertTimeout(options?.timeoutMs)
  if (options?.timeoutMs) assertTimeouts(driver)
  const { sql, label } = labelled(query, options?.label, context)
  let call: DriverCallOptions | undefined = options
  if (label !== options?.label) call = { ...call, label }
  // A prepared statement's name stands for one text, and the comment is part of it.
  if (sql !== query.sql && call?.statementName !== undefined) {
    call = { ...call, statementName: statementNameOf(sql) }
  }
  const timeoutMs = options?.timeoutMs ?? context?.timeoutMs ?? 0
  const limit = startLimit({ signal: options?.signal, timeoutMs, label, scope: "statement" })
  if (timeoutMs > 0) call = { ...call, timeoutMs, signal: limit.signal }
  return { sql, label, call: callOptions(query, call, hints), limit }
}

function sensitiveParams(query: CompiledQuery, context: RunContext): readonly number[] {
  const count = query.params.length
  const known = statementInfoOf(query)?.sensitiveParams(count)
  return known ?? (context.hidesParams ? positions(count) : [])
}

export function eventBase(
  kind: QueryEventKind,
  query: CompiledQuery,
  statement: Pick<Sent, "sql" | "label">,
  context: RunContext,
): QueryEventBase {
  const facts = statementInfoOf(query)?.facts
  return {
    kind,
    sql: statement.sql,
    params: query.params,
    sensitiveParams: sensitiveParams(query, context),
    engine: context.engine,
    target: context.target,
    operation: facts?.operation,
    table: facts?.table,
    tables: facts?.tables ?? [],
    txId: context.txId,
    depth: context.depth,
    attempt: context.attempt,
    context: context.context,
    label: statement.label,
    crossTenantReason: facts?.crossTenantReason,
    id: allocQueryEventId(),
  }
}

/**
 * Send a statement, stop its clock when it settles, turn a rejection into what the caller gets and
 * wrap it all in start / end / error events.
 */
async function send<T>(
  kind: QueryEventKind,
  driver: Driver,
  query: CompiledQuery,
  statement: Sent,
  context: RunContext | undefined,
  run: () => Promise<T>,
  endExtras: (result: T) => { rowCount?: number; affected?: number },
): Promise<T> {
  const emit = context?.emit
  const base = emit && eventBase(kind, query, statement, context!)
  const start = now()
  if (base) emit({ ...base, phase: "start" })
  let result: T
  try {
    result = await run()
  } catch (cause) {
    const site = callSite(context, send)
    const error = failure(cause, driver, query, statement, context, site)
    if (base) emit({ ...base, phase: "error", durationMs: now() - start, error })
    throw error
  } finally {
    statement.limit.dispose()
  }
  if (base) emit({ ...base, phase: "end", durationMs: now() - start, ...endExtras(result) })
  return result
}

function failure(
  cause: unknown,
  driver: Driver,
  query: CompiledQuery,
  { sql, limit }: Sent,
  context: RunContext | undefined,
  site: CallSite | undefined,
): unknown {
  const { signal, check } = limit
  return atCaller(
    wrapDriverError(cause, { driver, context, sql, params: query.params, signal, check }),
    site,
  )
}

function callOptions(
  query: CompiledQuery,
  options: DriverCallOptions | undefined,
  hints?: DriverCallOptions["hints"],
): DriverCallOptions | undefined {
  if (hints === undefined && query.paramTypes === undefined) return options
  return {
    ...options,
    ...(hints === undefined ? {} : { hints }),
    ...(query.paramTypes === undefined ? {} : { paramTypes: query.paramTypes }),
  }
}

/**
 * Run a compiled query that is expected to return rows (SELECT, or
 * INSERT/UPDATE/DELETE RETURNING), apply row transforms, and return
 * the rows.
 */
export async function runQuery(
  driver: Driver,
  query: CompiledQuery,
  transform: RowTransformer,
  options?: DriverCallOptions,
  context?: RunContext,
): Promise<Row[]> {
  const statement = sent(driver, query, options, context, transform.hints)
  const rows = await send(
    "query",
    driver,
    query,
    statement,
    context,
    () => driver.query(statement.sql, query.params, statement.call),
    (r) => ({ rowCount: r.length }),
  )
  return transform(rows)
}

/** Sends `chunks` as the data of `query`, a `COPY … FROM STDIN`; resolves the number of rows. */
export async function runCopy(
  driver: Driver,
  query: CompiledQuery,
  chunks: AsyncIterable<string>,
  options?: DriverCallOptions,
  context?: RunContext,
): Promise<number> {
  const statement = sent(driver, query, options, context)
  return await send(
    "execute",
    driver,
    query,
    statement,
    context,
    () => driver.copy!(statement.sql, chunks, statement.call),
    (affected) => ({ affected }),
  )
}

/**
 * What makes the rows of a statement. `query` lets statements of one text share their plan, and
 * `given` as a function is called only when a plan has to be made or a plugin or hook reads rows.
 */
export function resultTransformer(
  exec: SumakExecutor,
  given?: ResultContext | (() => ResultContext),
  query?: CompiledQuery,
): RowTransformer {
  let made: ResultContext | undefined
  const context = (): ResultContext | undefined => (made ??= contextWithSources(exec, given))
  const isRead = (): boolean => exec.readsResults?.() !== false
  // A plugin that needs to know where a column comes from refuses before anything is sent.
  if (isRead()) context()
  const plan = planOf(exec, context, query)
  const finish = (rows: Row[]): Row[] => (isRead() ? exec.transformResult(rows, context()) : rows)
  if (plan === undefined) return finish
  const transform: RowTransformer = (rows: Row[]) => {
    const decoded = applyResultPlan(plan, rows)
    if (plan.nested.length > 0) {
      exec.transformNested?.(decoded, plan.nested, context()?.outputSources)
    }
    return finish(decoded)
  }
  if (plan.bigint || plan.aggregates !== undefined || plan.json !== undefined) {
    transform.hints = {
      ...(plan.bigint ? { bigint: true } : {}),
      ...(plan.json === undefined ? {} : { json: plan.json }),
      ...(plan.aggregates === undefined ? {} : { jsonText: plan.aggregates }),
    }
  }
  return transform
}

function contextWithSources(
  exec: SumakExecutor,
  given: ResultContext | (() => ResultContext) | undefined,
): ResultContext | undefined {
  const ctx = typeof given === "function" ? given() : given
  const sources = ctx?.node === undefined ? undefined : exec.outputSources?.(ctx.node)
  return sources === undefined ? ctx : { ...ctx, outputSources: sources }
}

function planOf(
  exec: SumakExecutor,
  context: () => ResultContext | undefined,
  query: CompiledQuery | undefined,
): ResultPlan | undefined {
  const kept = query === undefined ? undefined : statementInfoOf(query)?.kept
  if (kept?.plan !== undefined) return kept.plan ?? undefined
  const node = context()?.node
  const plan = node === undefined ? undefined : exec.resultPlan?.(node)
  // A nested plan holds its query, and with it the values of one call.
  if (kept !== undefined && (plan === undefined || plan.nested.length === 0)) {
    kept.plan = plan ?? null
  }
  return plan
}

/**
 * Run a compiled query that is not expected to return rows (INSERT /
 * UPDATE / DELETE without RETURNING, DDL, TCL).
 */
export async function runExecute(
  driver: Driver,
  query: CompiledQuery,
  options?: DriverCallOptions,
  context?: RunContext,
): Promise<ExecuteResult> {
  const statement = sent(driver, query, options, context)
  return await send(
    "execute",
    driver,
    query,
    statement,
    context,
    () => driver.execute(statement.sql, query.params, statement.call),
    (r) => ({ affected: r.affected }),
  )
}

/**
 * Return the single row expected from a query that must match exactly
 * one record. Used by `.one()`.
 */
export async function runOne(
  driver: Driver,
  query: CompiledQuery,
  transform: RowTransformer,
  options?: DriverCallOptions & OneOptions,
  context?: RunContext,
): Promise<Row> {
  let call: DriverCallOptions | undefined = options
  let error: OneOptions["error"]
  if (options !== undefined && "error" in options) {
    ;({ error, ...call } = options)
  }
  const rows = await runQuery(driver, query, transform, call, context)
  if (rows.length === 1) return rows[0]!
  if (error !== undefined) throw error({ rowCount: rows.length, sql: query.sql })
  throw rows.length === 0
    ? new NotFoundError(query.sql)
    : new TooManyRowsError(rows.length, query.sql)
}

/**
 * Return the first row or `null`. Used by `.first()`.
 */
export async function runFirst(
  driver: Driver,
  query: CompiledQuery,
  transform: RowTransformer,
  options?: DriverCallOptions,
  context?: RunContext,
): Promise<Row | null> {
  const rows = await runQuery(driver, query, transform, options, context)
  return rows[0] ?? null
}

/**
 * Run a compiled query as a row stream through the driver's `stream()`; a driver without one is
 * refused at the first read. A time limit bounds each wait for the driver, not the iteration.
 *
 * onQuery events: one start, one end (after the iterator drains),
 * or one error (if the driver / transform throws). Early `break` in
 * the consumer still fires the end event with the rows actually
 * yielded so observers see accurate `rowCount`.
 */
export async function* runStream(
  driver: Driver,
  query: CompiledQuery,
  transform: RowTransformer,
  options?: DriverCallOptions,
  context?: RunContext,
): AsyncIterable<Row> {
  const site = callSite(context, runStream)
  assertStreams(driver)
  const { batchSize = 100 } = options ?? {}
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new InvalidArgumentError(`batchSize must be a positive integer, got ${echo(batchSize)}.`)
  }
  const statement = sent(driver, query, { ...options, batchSize }, context, transform.hints)
  const { sql, call, limit } = statement
  const emit = context?.emit
  const base = emit && eventBase("query", query, statement, context!)
  const start = now()
  if (base) emit({ ...base, phase: "start" })

  let yielded = 0
  let errored = false
  let waiting = true
  try {
    // Rows pass through the row transform one by one, so a masking plugin sees every row.
    for await (const row of driver.stream(sql, query.params, call)) {
      waiting = false
      limit.pause()
      const [transformed] = transform([row])
      yielded++
      if (transformed) yield transformed
      waiting = true
      limit.restart()
    }
  } catch (cause) {
    errored = true
    const error = waiting ? failure(cause, driver, query, statement, context, site) : cause
    if (base) emit({ ...base, phase: "error", durationMs: now() - start, error })
    throw error
  } finally {
    limit.dispose()
    // The finally fires for both natural completion and for early
    // `break` from the consumer — in both cases we want an `end`
    // event so observers see the actual rowCount. An explicit
    // `throw` in the try takes the errored path and skips this.
    if (!errored && base) {
      emit({ ...base, phase: "end", durationMs: now() - start, rowCount: yielded })
    }
  }
}
