import { DbError } from "../errors.ts"
import type { CompiledQuery } from "../types.ts"
import { assertTimeouts } from "./capabilities.ts"
import { eventBase, labelled, runExecute, runQuery } from "./execute.ts"
import type { RowTransformer, RunContext } from "./execute.ts"
import { assertTimeout, now, startLimit } from "./limit.ts"
import { abortError } from "./types.ts"
import type { BatchOptions, BatchResult, BatchStatement, Driver, Row, RunOptions } from "./types.ts"
import { atCaller, callSite, wrapDriverError } from "./wrap-error.ts"

/** One compiled statement among several that run together. */
export interface StatementCall {
  readonly query: CompiledQuery
  /** Decodes its rows; a statement without it returns none. */
  readonly transform?: RowTransformer
  /** What the caller gets for it, awaited. */
  readonly finish: (result: BatchResult) => unknown
}

function markIndex(error: unknown, index: number): unknown {
  if (error instanceof DbError && !Object.isFrozen(error)) {
    ;(error as { batchIndex?: number }).batchIndex = index
  }
  return error
}

/** Runs `calls` one after the other; a failure names the position of its statement. */
export async function runSequence(
  driver: Driver,
  calls: readonly StatementCall[],
  options: RunOptions | undefined,
  context: RunContext | undefined,
  /** The position of the first call. */
  from = 0,
): Promise<unknown[]> {
  const results: unknown[] = []
  for (const [index, { query, transform, finish }] of calls.entries()) {
    try {
      results.push(
        await finish(
          transform
            ? await runQuery(driver, query, transform, options, context)
            : await runExecute(driver, query, options, context),
        ),
      )
    } catch (error) {
      throw markIndex(error, from + index)
    }
  }
  return results
}

/** The position of the statement the client says failed. */
function failedIndex(driver: Driver, cause: unknown, count: number): number | undefined {
  let index: number | undefined
  try {
    index = driver.errorInfo?.(cause)?.batchIndex
  } catch {
    // Reading an error must not replace it.
  }
  return index !== undefined && Number.isInteger(index) && index >= 0 && index < count
    ? index
    : undefined
}

/**
 * Hands `calls` to `driver.batch()` as one. Each statement has its own start and end events; when
 * the batch fails, nothing was applied and every statement gets the error event.
 */
export async function runDriverBatch(
  driver: Driver & Required<Pick<Driver, "batch">>,
  calls: readonly StatementCall[],
  options: BatchOptions,
  context: RunContext | undefined,
): Promise<unknown[]> {
  const site = callSite(context, runDriverBatch)
  const { signal: given, timeoutMs: ownTimeout, label, ...transaction } = options
  assertTimeout(ownTimeout)
  if (ownTimeout) assertTimeouts(driver)
  if (given?.aborted) throw abortError(given)
  const timeoutMs = ownTimeout ?? context?.timeoutMs ?? 0
  const texts = calls.map(({ query }) => labelled(query, label, context))
  const statements = calls.map(({ query, transform }, i): BatchStatement => ({
    sql: texts[i]!.sql,
    params: query.params,
    returnsRows: transform !== undefined,
    ...(query.paramTypes === undefined ? {} : { paramTypes: query.paramTypes }),
    ...(transform?.hints === undefined ? {} : { hints: transform.hints }),
  }))
  const emit = context?.emit
  const bases = emit
    ? calls.map(({ query, transform }, i) =>
        eventBase(transform ? "query" : "execute", query, texts[i]!, context!),
      )
    : []
  const limit = startLimit({ signal: given, timeoutMs, label, scope: "transaction" })
  const start = now()
  for (const base of bases) emit!({ ...base, phase: "start" })
  let results: readonly BatchResult[]
  try {
    results = await driver.batch(statements, {
      ...transaction,
      ...(label === undefined ? {} : { label }),
      ...(limit.signal === undefined ? {} : { signal: limit.signal }),
      ...(timeoutMs > 0 ? { timeoutMs } : {}),
    })
  } catch (cause) {
    const index = failedIndex(driver, cause, calls.length)
    const failed = index === undefined ? undefined : statements[index]
    const wrapped = wrapDriverError(cause, {
      driver,
      context,
      sql: failed?.sql ?? statements.map((s) => s.sql).join(";\n"),
      params: failed?.params ?? statements.flatMap((s) => s.params),
      signal: limit.signal,
      check: limit.check,
    })
    const error = atCaller(index === undefined ? wrapped : markIndex(wrapped, index), site)
    for (const base of bases) emit!({ ...base, phase: "error", durationMs: now() - start, error })
    throw error
  } finally {
    limit.dispose()
  }
  const durationMs = now() - start
  for (const [i, base] of bases.entries()) {
    const result = results[i]!
    emit!({
      ...base,
      phase: "end",
      durationMs,
      ...("affected" in result ? { affected: result.affected } : { rowCount: result.length }),
    })
  }
  const outcomes: unknown[] = []
  for (const [i, { transform, finish }] of calls.entries()) {
    outcomes.push(await finish(transform ? transform(results[i] as Row[]) : results[i]!))
  }
  return outcomes
}
