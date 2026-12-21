import type { ASTNode, SelectNode } from "../ast/nodes.ts"
import { SumakError } from "../errors.ts"
import type { ResultContext } from "../plugin/types.ts"
import type { CompiledQuery } from "../types.ts"
import { applyResultPlan } from "./result-plan.ts"
import type { ResultPlan } from "./result-plan.ts"
import type { OutputSources } from "./result-sources.ts"
import { AbortError } from "./types.ts"
import type {
  Driver,
  DriverCallOptions,
  ExecuteResult,
  OnQueryListener,
  QueryEvent,
  Row,
} from "./types.ts"

/**
 * Minimal surface a builder needs to execute. Lets builders call into
 * their parent `Sumak` without importing the class itself (circular).
 *
 * `transformResult` takes an optional {@link ResultContext} so
 * enricher plugins (issue #90, RLS tagging, masking) can see which
 * query produced the rows. Builders derive the context from the AST
 * they just compiled and pass it through.
 *
 * `onQuery` is the configured observability listener, or `undefined`
 * if none was registered. Builders call into this via the `runQuery`
 * / `runExecute` helpers below, which emit start / end / error
 * events around the driver call.
 */
export interface SumakExecutor {
  driver(): Driver
  driverOrNull(): Driver | undefined
  transformResult(rows: Row[], ctx?: ResultContext): Row[]
  /** What decoding the rows of `node` needs; `undefined` when its rows pass through. */
  resultPlan?(node: ASTNode): ResultPlan | undefined
  /** Which columns each output of `node` reads; `undefined` unless a plugin needs it. */
  outputSources?(node: ASTNode): OutputSources | undefined
  /** Throws when a result plugin cannot run on rows one at a time. */
  assertStreamable?(): void
  onQuery?(): OnQueryListener | undefined
}

export type { ASTNode }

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

function clip(sql: string): string {
  return sql.length > 200 ? `${sql.slice(0, 200)}…` : sql
}

export class NotFoundError extends UnexpectedRowCountError {
  readonly code = "SUMAK_ROW_NOT_FOUND"
  declare readonly rowCount: 0
  constructor(sql: string) {
    super(`.one() found 0 rows for: ${clip(sql)}. Use .first() if the row may be missing.`, 0, sql)
    this.name = "NotFoundError"
  }
}

export class TooManyRowsError extends UnexpectedRowCountError {
  readonly code = "SUMAK_ROW_TOO_MANY"
  constructor(rowCount: number, sql: string) {
    super(
      `.one() found ${rowCount} rows for: ${clip(sql)}. Add .where() or .limit(1), or use .first() to take the first row.`,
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

export interface OneOptions {
  signal?: AbortSignal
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

/**
 * Emit an event to the optional listener, swallowing any error it
 * throws so an observability bug can never take down the caller.
 * Listener is called synchronously — if they need async work they
 * should buffer and flush on their own schedule.
 */
function emit(listener: OnQueryListener | undefined, event: QueryEvent): void {
  if (!listener) return
  try {
    listener(event)
  } catch {
    // Silenced on purpose — see docstring on OnQueryListener.
  }
}

/** Current time in ms with as much precision as the runtime offers. */
function now(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now()
}

/**
 * Wrap a driver call in start / end / error events for the
 * observability listener. Kept internal because the variance (row
 * count vs affected, kind discriminator) is only needed by the helper
 * functions below — external plugins use the hooks system instead.
 */
async function withEvents<T>(
  listener: OnQueryListener | undefined,
  kind: "query" | "execute" | "transaction",
  sql: string,
  params: readonly unknown[],
  run: () => Promise<T>,
  endExtras?: (result: T) => { rowCount?: number; affected?: number },
  txPhase?: "begin" | "commit" | "rollback",
  id?: number,
): Promise<T> {
  const eventId = id ?? allocQueryEventId()
  const start = now()
  emit(listener, { phase: "start", kind, sql, params, id: eventId, txPhase })
  try {
    const result = await run()
    const extras = endExtras ? endExtras(result) : {}
    emit(listener, {
      phase: "end",
      kind,
      sql,
      params,
      id: eventId,
      durationMs: now() - start,
      txPhase,
      ...extras,
    })
    return result
  } catch (error) {
    emit(listener, {
      phase: "error",
      kind,
      sql,
      params,
      id: eventId,
      durationMs: now() - start,
      txPhase,
      error,
    })
    throw error
  }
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
  listener?: OnQueryListener,
): Promise<Row[]> {
  const call = callOptions(query, options, transform.hints)
  const rows = await withEvents(
    listener,
    "query",
    query.sql,
    query.params,
    () => driver.query(query.sql, query.params, call),
    (r) => ({ rowCount: r.length }),
  )
  return transform(rows)
}

/** Build a transform closure that forwards a ResultContext to the executor. */
export function resultTransformer(exec: SumakExecutor, given?: ResultContext): RowTransformer {
  const sources = given?.node === undefined ? undefined : exec.outputSources?.(given.node)
  const ctx = sources === undefined ? given : { ...given, outputSources: sources }
  const plan = ctx?.node === undefined ? undefined : exec.resultPlan?.(ctx.node)
  if (plan === undefined) return (rows: Row[]) => exec.transformResult(rows, ctx)
  const transform: RowTransformer = (rows: Row[]) =>
    exec.transformResult(applyResultPlan(plan, rows), ctx)
  if (plan.bigint || plan.aggregates !== undefined) {
    transform.hints = {
      ...(plan.bigint ? { bigint: true } : {}),
      ...(plan.aggregates === undefined ? {} : { jsonText: plan.aggregates }),
    }
  }
  return transform
}

/**
 * Pull the listener off an executor, hiding the optional-method
 * boilerplate. Builders thread this into `runQuery` / `runExecute` so
 * the observability events carry through when a listener is set and
 * stay zero-cost when one isn't.
 */
export function listenerFor(exec: SumakExecutor): OnQueryListener | undefined {
  return exec.onQuery?.()
}

/**
 * Run a compiled query that is not expected to return rows (INSERT /
 * UPDATE / DELETE without RETURNING, DDL, TCL).
 */
export async function runExecute(
  driver: Driver,
  query: CompiledQuery,
  options?: DriverCallOptions,
  listener?: OnQueryListener,
): Promise<ExecuteResult> {
  return withEvents(
    listener,
    "execute",
    query.sql,
    query.params,
    () => driver.execute(query.sql, query.params, callOptions(query, options)),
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
  options?: DriverCallOptions & Pick<OneOptions, "error">,
  listener?: OnQueryListener,
): Promise<Row> {
  let call: DriverCallOptions | undefined = options
  let error: OneOptions["error"]
  if (options !== undefined && "error" in options) {
    ;({ error, ...call } = options)
  }
  const rows = await runQuery(driver, query, transform, call, listener)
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
  listener?: OnQueryListener,
): Promise<Row | null> {
  const rows = await runQuery(driver, query, transform, options, listener)
  return rows[0] ?? null
}

/**
 * Run a compiled query as a row stream. Delegates to the driver's
 * `stream()` when present; otherwise falls back to buffering via
 * `query()` + yielding one-by-one from memory. The fallback is
 * correct but loses the memory benefit — callers who care about
 * memory on huge results should pair sumak with a driver that
 * implements `stream()` natively.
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
  listener?: OnQueryListener,
): AsyncIterable<Row> {
  const id = allocQueryEventId()
  const start = perfNow()
  const call = callOptions(query, options, transform.hints)
  emit(listener, {
    phase: "start",
    kind: "query",
    sql: query.sql,
    params: query.params,
    id,
  })

  let yielded = 0
  let errored = false
  try {
    if (driver.stream) {
      // Native streaming: the driver handles cursor lifecycle. We
      // pass rows through the row transform one by one so a
      // subjectType / masking plugin sees every row regardless of
      // whether it was buffered or streamed.
      for await (const row of driver.stream(query.sql, query.params, call)) {
        const [transformed] = transform([row])
        yielded++
        if (transformed) yield transformed
      }
    } else {
      // Fallback: buffer the result set once, then yield in order.
      // Not a true stream; documented on `.stream()` so callers
      // know to pair sumak with a streaming-capable driver when
      // memory matters.
      const rows = await driver.query(query.sql, query.params, call)
      const transformed = transform(rows)
      for (const row of transformed) {
        if (options?.signal?.aborted)
          throw new AbortError(undefined, { cause: options.signal.reason })
        yielded++
        yield row
      }
    }
  } catch (error) {
    errored = true
    emit(listener, {
      phase: "error",
      kind: "query",
      sql: query.sql,
      params: query.params,
      id,
      durationMs: perfNow() - start,
      error,
    })
    throw error
  } finally {
    // The finally fires for both natural completion and for early
    // `break` from the consumer — in both cases we want an `end`
    // event so observers see the actual rowCount. An explicit
    // `throw` in the try takes the errored path and skips this.
    if (!errored) {
      emit(listener, {
        phase: "end",
        kind: "query",
        sql: query.sql,
        params: query.params,
        id,
        durationMs: perfNow() - start,
        rowCount: yielded,
      })
    }
  }
}

function perfNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now()
}

/**
 * Run a function around BEGIN / COMMIT / ROLLBACK events. The
 * transaction runner (see transaction.ts) hands this helper a `beginFn`
 * that actually emits the BEGIN statement, the body, and finally a
 * commit / rollback function — the events are emitted around it here
 * so every driver implementation shares the same observability hooks.
 */
export async function withTransactionEvents<T>(
  listener: OnQueryListener | undefined,
  beginSql: string,
  body: () => Promise<T>,
  onCommit: (id: number) => void,
  onRollback: (id: number) => void,
): Promise<T> {
  const id = allocQueryEventId()
  await withEvents(
    listener,
    "transaction",
    beginSql,
    [],
    () => Promise.resolve(),
    () => ({}),
    "begin",
    id,
  )
  try {
    const result = await body()
    onCommit(id)
    return result
  } catch (err) {
    onRollback(id)
    throw err
  }
}
