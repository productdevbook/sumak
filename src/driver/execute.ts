import type { ASTNode, SelectNode } from "../ast/nodes.ts"
import type { Engine } from "../dialect/types.ts"
import { SumakError } from "../errors.ts"
import type { ResultContext } from "../plugin/types.ts"
import type { CompiledQuery } from "../types.ts"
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
import { AbortError } from "./types.ts"
import type {
  Driver,
  DriverCallOptions,
  ExecuteResult,
  QueryEvent,
  QueryEventBase,
  QueryEventKind,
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
  /** Throws when a result plugin cannot run on rows one at a time. */
  assertStreamable?(): void
  runContext?(): RunContext
}

/** What an instance adds to the statements it runs: their events and the label comment. */
export interface RunContext {
  /** Calls every listener; never throws. `undefined` when there is none. */
  readonly emit: ((event: QueryEvent) => void) | undefined
  readonly engine: Engine
  readonly sqlComments: boolean
  /** The schema has a sensitive column, so a parameter nothing is known about is hidden. */
  readonly hidesParams: boolean
  readonly txId: number | undefined
  readonly depth: number
  readonly attempt: number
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

/**
 * What every method that runs a statement takes: `.many()`, `.one()`, `.first()`, `.exec()`,
 * `.stream()` and the methods of a compiled query.
 *
 * ```ts
 * import type { RunOptions } from "sumak"
 *
 * const options: RunOptions = { label: "users.list", signal: AbortSignal.timeout(1000) }
 * await db.selectFrom("users").select("id").many(options)
 * ```
 */
export interface RunOptions {
  signal?: AbortSignal
  /** Names this run in query events; wins over the `.label()` of the statement. */
  label?: string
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

/** Current time in ms with as much precision as the runtime offers. */
export function now(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now()
}

interface Sent {
  readonly sql: string
  readonly label: string | undefined
  readonly call: DriverCallOptions | undefined
}

/** The text and the options that reach the driver. */
function sent(
  query: CompiledQuery,
  options: (DriverCallOptions & RunOptions) | undefined,
  context: RunContext | undefined,
  hints?: DriverCallOptions["hints"],
): Sent {
  let call: DriverCallOptions | undefined = options
  let label = statementInfoOf(query)?.label
  if (options !== undefined && "label" in options) {
    const { label: own, ...rest } = options
    call = rest
    label = own ?? label
  }
  if (label !== undefined) assertLabel(label)
  let sql = query.sql
  if (label !== undefined && context?.sqlComments) {
    sql = withLabelComment(sql, label)
    // A prepared statement's name stands for one text, and the comment is part of it.
    if (call?.statementName !== undefined) call = { ...call, statementName: statementNameOf(sql) }
  }
  return { sql, label, call: callOptions(query, call, hints) }
}

function sensitiveParams(query: CompiledQuery, context: RunContext): readonly number[] {
  const count = query.params.length
  const known = statementInfoOf(query)?.sensitiveParams(count)
  return known ?? (context.hidesParams ? positions(count) : [])
}

function eventBase(
  kind: QueryEventKind,
  query: CompiledQuery,
  statement: Sent,
  context: RunContext,
): QueryEventBase {
  const facts = statementInfoOf(query)?.facts
  return {
    kind,
    sql: statement.sql,
    params: query.params,
    sensitiveParams: sensitiveParams(query, context),
    engine: context.engine,
    operation: facts?.operation,
    table: facts?.table,
    tables: facts?.tables ?? [],
    txId: context.txId,
    depth: context.depth,
    attempt: context.attempt,
    label: statement.label,
    crossTenantReason: facts?.crossTenantReason,
    id: allocQueryEventId(),
  }
}

/**
 * Wrap a driver call in start / end / error events. Kept internal because the variance (row count
 * vs affected) is only needed by the helper functions below; external plugins use the hooks
 * system instead.
 */
async function withEvents<T>(
  kind: QueryEventKind,
  query: CompiledQuery,
  statement: Sent,
  context: RunContext | undefined,
  run: () => Promise<T>,
  endExtras: (result: T) => { rowCount?: number; affected?: number },
): Promise<T> {
  const emit = context?.emit
  if (context === undefined || emit === undefined) return run()
  const base = eventBase(kind, query, statement, context)
  const start = now()
  emit({ ...base, phase: "start" })
  let result: T
  try {
    result = await run()
  } catch (error) {
    emit({ ...base, phase: "error", durationMs: now() - start, error })
    throw error
  }
  emit({ ...base, phase: "end", durationMs: now() - start, ...endExtras(result) })
  return result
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
  options?: DriverCallOptions & RunOptions,
  context?: RunContext,
): Promise<Row[]> {
  const statement = sent(query, options, context, transform.hints)
  const rows = await withEvents(
    "query",
    query,
    statement,
    context,
    () => driver.query(statement.sql, query.params, statement.call),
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
  const transform: RowTransformer = (rows: Row[]) => {
    const decoded = applyResultPlan(plan, rows)
    if (plan.nested.length > 0) exec.transformNested?.(decoded, plan.nested, sources)
    return exec.transformResult(decoded, ctx)
  }
  if (plan.bigint || plan.aggregates !== undefined) {
    transform.hints = {
      ...(plan.bigint ? { bigint: true } : {}),
      ...(plan.aggregates === undefined ? {} : { jsonText: plan.aggregates }),
    }
  }
  return transform
}

/**
 * Run a compiled query that is not expected to return rows (INSERT /
 * UPDATE / DELETE without RETURNING, DDL, TCL).
 */
export async function runExecute(
  driver: Driver,
  query: CompiledQuery,
  options?: DriverCallOptions & RunOptions,
  context?: RunContext,
): Promise<ExecuteResult> {
  const statement = sent(query, options, context)
  return withEvents(
    "execute",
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
  let call: (DriverCallOptions & RunOptions) | undefined = options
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
  options?: DriverCallOptions & RunOptions,
  context?: RunContext,
): Promise<Row | null> {
  const rows = await runQuery(driver, query, transform, options, context)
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
  options?: DriverCallOptions & RunOptions,
  context?: RunContext,
): AsyncIterable<Row> {
  const statement = sent(query, options, context, transform.hints)
  const { sql, call } = statement
  const emit = context?.emit
  const base = emit && eventBase("query", query, statement, context!)
  const start = now()
  if (base) emit({ ...base, phase: "start" })

  let yielded = 0
  let errored = false
  try {
    if (driver.stream) {
      // Native streaming: the driver handles cursor lifecycle. We
      // pass rows through the row transform one by one so a
      // subjectType / masking plugin sees every row regardless of
      // whether it was buffered or streamed.
      for await (const row of driver.stream(sql, query.params, call)) {
        const [transformed] = transform([row])
        yielded++
        if (transformed) yield transformed
      }
    } else {
      // Fallback: buffer the result set once, then yield in order.
      // Not a true stream; documented on `.stream()` so callers
      // know to pair sumak with a streaming-capable driver when
      // memory matters.
      const rows = await driver.query(sql, query.params, call)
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
    if (base) emit({ ...base, phase: "error", durationMs: now() - start, error })
    throw error
  } finally {
    // The finally fires for both natural completion and for early
    // `break` from the consumer — in both cases we want an `end`
    // event so observers see the actual rowCount. An explicit
    // `throw` in the try takes the errored path and skips this.
    if (!errored && base) {
      emit({ ...base, phase: "end", durationMs: now() - start, rowCount: yielded })
    }
  }
}
