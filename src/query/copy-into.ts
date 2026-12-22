import type { ASTNode, InsertNode } from "../ast/nodes.ts"
import { runSequence } from "../driver/batch.ts"
import type { StatementCall } from "../driver/batch.ts"
import { assertBatches, assertTimeouts } from "../driver/capabilities.ts"
import { runCopy } from "../driver/execute.ts"
import type { RunContext } from "../driver/execute.ts"
import { assertTimeout, startLimit } from "../driver/limit.ts"
import { StatementInfo, assertLabel, describeStatement } from "../driver/statement.ts"
import { abortError, withSignal } from "../driver/types.ts"
import type { Driver, RunOptions } from "../driver/types.ts"
import { InvalidArgumentError, InvalidQueryError } from "../errors.ts"
import { isValue, printCopy, printCopyRows } from "../printer/copy.ts"
import type { CompiledQuery } from "../types.ts"
import { plainInsert } from "./batch-item.ts"
import { insertChunks } from "./insert-many.ts"
import { insertInto } from "./insert.ts"
import type { WriteContext } from "./write.ts"

/**
 * What `db.copyInto()` resolves to: how many rows it wrote, and whether they went through `COPY`
 * or through INSERT statements.
 *
 * ```ts
 * import type { CopyResult } from "sumak"
 *
 * export const report = ({ rows, method }: CopyResult): string => `${rows} rows by ${method}`
 * ```
 */
export interface CopyResult {
  readonly rows: number
  readonly method: "copy" | "insert"
}

/** The connection a copy runs on, and the ways to several statements as one. */
export interface CopyHost {
  readonly driver: Driver
  readonly context: RunContext
  /** Whether the connection is in a transaction already. */
  readonly nested: boolean
  transaction<R>(
    fn: (driver: Driver, context: RunContext) => Promise<R>,
    options: RunOptions,
  ): Promise<R>
  runAll(calls: readonly StatementCall[], options: RunOptions): Promise<unknown[]>
}

type RowObject = Readonly<Record<string, unknown>>
type Source = Iterator<unknown> | AsyncIterator<unknown>

/** Rows sent as one piece of a COPY. */
const COPY_ROWS = 100
/** The most rows held in memory for one INSERT. */
const INSERT_ROWS = 1000

/** Every source a copy has read from; a transaction that runs again meets its own once more. */
const read = new WeakSet<object>()

/** The rows of the caller, pulled when they are asked for; each has the columns of the first. */
class RowReader {
  readonly #source: Source
  readonly #signal: AbortSignal | undefined
  readonly #ahead: RowObject[] = []
  #columns: readonly string[] | undefined
  #count = 0
  #pulling = false
  /** The transaction runs again, and a run before this one may have used the source up. */
  readonly #again: boolean
  done = false

  constructor(rows: unknown, signal: AbortSignal | undefined, attempt: number) {
    const from = rows as
      | { [Symbol.asyncIterator]?: () => Source; [Symbol.iterator]?: () => Source }
      | null
      | undefined
    const open = from?.[Symbol.asyncIterator] ?? from?.[Symbol.iterator]
    if (typeof open !== "function" || typeof rows === "string") {
      throw new InvalidArgumentError(
        "db.copyInto() takes an iterable or an async iterable of rows.",
      )
    }
    const source = from as object
    this.#again = attempt > 1 && read.has(source)
    this.#source = open.call(from)
    if (this.#again && (this.#source as object) === source) this.#refuse()
    read.add(source)
    this.#signal = signal
  }

  #refuse(): never {
    throw new InvalidArgumentError(
      "db.copyInto() cannot read these rows a second time, and the transaction runs again: make the source inside the callback.",
    )
  }

  async #next(): Promise<RowObject | undefined> {
    if (this.done) return undefined
    if (this.#signal?.aborted) throw abortError(this.#signal)
    const pulled = this.#source.next()
    this.#pulling = true
    const next = "then" in pulled ? await withSignal(this.#signal, pulled) : pulled
    this.#pulling = false
    if (next.done) {
      this.done = true
      if (this.#again && this.#count === 0) this.#refuse()
      return undefined
    }
    return this.#row(next.value)
  }

  #row(value: unknown): RowObject {
    this.#count++
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new InvalidArgumentError(`row ${this.#count} of db.copyInto() is not an object.`)
    }
    const row = value as RowObject
    const given = Object.keys(row).filter((key) => row[key] !== undefined)
    if (this.#columns === undefined) {
      if (given.length === 0) {
        throw new InvalidArgumentError("the first row of db.copyInto() has no columns.")
      }
      this.#columns = given
      return row
    }
    const columns = this.#columns
    if (given.length !== columns.length || !columns.every((c) => given.includes(c))) {
      throw new InvalidArgumentError(
        `row ${this.#count} of db.copyInto() has the columns [${given.join(", ")}], the first has [${columns.join(", ")}].`,
      )
    }
    return Object.fromEntries(columns.map((c) => [c, row[c]]))
  }

  /** The number of columns, read from the first row; `undefined` when there is none. */
  async width(): Promise<number | undefined> {
    const first = await this.#next()
    if (first !== undefined) this.#ahead.push(first)
    return this.#columns?.length
  }

  async take(count: number): Promise<RowObject[]> {
    const rows = this.#ahead.splice(0, count)
    while (rows.length < count) {
      const row = await this.#next()
      if (row === undefined) break
      rows.push(row)
    }
    return rows
  }

  async close(): Promise<void> {
    if (this.done) return
    this.done = true
    const closing = (async () => this.#source.return?.())().catch(() => {})
    // A source that has not answered would keep its own return() waiting.
    if (!this.#pulling) await closing
  }
}

function assertValues(node: InsertNode): void {
  for (const row of node.values) {
    const at = row.findIndex((cell) => !isValue(cell))
    if (at < 0) continue
    throw new InvalidQueryError(
      `db.copyInto() writes values only, and "${node.columns[at]}" of "${node.table.name}" is an SQL expression, from a row or from a plugin; use db.insertMany().`,
    )
  }
}

/** The statement after hooks and plugins, which may add values to it and nothing else. */
function lowered(ctx: WriteContext, node: InsertNode): InsertNode {
  const out: ASTNode = ctx.lower!(node)
  if (
    !plainInsert(out) ||
    (out as InsertNode).source !== undefined ||
    (out as InsertNode).defaultValues ||
    (out as InsertNode).overriding !== undefined ||
    (out as InsertNode).ctes.length > 0 ||
    (out as InsertNode).returning.length > 0
  ) {
    throw new InvalidQueryError(
      "db.copyInto() writes rows and nothing else, and a hook or a plugin gave the INSERT another clause; use db.insertMany().",
    )
  }
  assertValues(out as InsertNode)
  return out as InsertNode
}

export async function copyInto(
  ctx: WriteContext,
  table: string,
  rows: unknown,
  options: RunOptions,
  host: CopyHost,
): Promise<CopyResult> {
  const { driver } = host
  const { signal: given, timeoutMs, label } = options
  const byCopy = ctx.dialect.name === "pg" && driver.capabilities.copy && driver.copy !== undefined
  if (!byCopy) assertBatches(driver)
  assertTimeout(timeoutMs)
  if (timeoutMs) assertTimeouts(driver)
  if (label !== undefined) assertLabel(label)
  const limit = startLimit({
    signal: given,
    timeoutMs: timeoutMs ?? 0,
    label,
    scope: "transaction",
  })
  const { signal } = limit
  const own: RunOptions = {
    ...(label === undefined ? {} : { label }),
    ...(signal === undefined ? {} : { signal }),
  }
  const insert = insertInto<Record<string, unknown>, string, "pg">(ctx, table)
  const build = (list: RowObject[]): InsertNode => insert.values(list as never).build()
  try {
    const reader = new RowReader(rows, signal, host.context.attempt)
    try {
      return byCopy
        ? { rows: await copyRows(ctx, reader, build, own, host), method: "copy" }
        : { rows: await insertRows(ctx, reader, build, own, host), method: "insert" }
    } finally {
      await reader.close()
    }
  } finally {
    limit.dispose()
  }
}

async function copyRows(
  ctx: WriteContext,
  reader: RowReader,
  build: (rows: RowObject[]) => InsertNode,
  options: RunOptions,
  host: CopyHost,
): Promise<number> {
  const first = await reader.take(COPY_ROWS)
  if (first.length === 0) return 0
  const printer = ctx.dialect.createPrinter()
  const head = lowered(ctx, build(first))
  const sql = printCopy(head)
  const text = printCopyRows(head, printer)
  let failure: { readonly error: unknown } | undefined
  const chunks = async function* (): AsyncGenerator<string> {
    try {
      yield text
      for (;;) {
        const rows = await reader.take(COPY_ROWS)
        if (rows.length === 0) return
        const node = lowered(ctx, build(rows))
        if (printCopy(node) !== sql) {
          throw new InvalidQueryError(
            "a hook or a plugin gave some rows of db.copyInto() other columns than the first; use db.insertMany().",
          )
        }
        yield printCopyRows(node, printer)
      }
    } catch (error) {
      failure = { error }
      throw error
    }
  }
  const query: CompiledQuery = describeStatement(
    { sql, params: [] },
    new StatementInfo({ ...head, values: [] }, undefined, "COPY"),
  )
  try {
    return host.nested
      ? await host.transaction(
          (driver, context) => runCopy(driver, query, chunks(), options, context),
          {},
        )
      : await runCopy(host.driver, query, chunks(), options, host.context)
  } catch (error) {
    throw failure ? failure.error : error
  }
}

async function insertRows(
  ctx: WriteContext,
  reader: RowReader,
  build: (rows: RowObject[]) => InsertNode,
  options: RunOptions,
  host: CopyHost,
): Promise<number> {
  const width = await reader.width()
  if (width === undefined) return 0
  const size = Math.max(
    1,
    Math.min(
      INSERT_ROWS,
      ctx.dialect.capabilities.maxRowsPerValues ?? Infinity,
      Math.floor((ctx.maxParameters ?? Infinity) / width),
    ),
  )
  let checked = false
  const next = async (): Promise<StatementCall[]> => {
    const rows = await reader.take(size)
    if (rows.length === 0) return []
    const node = build(rows)
    assertValues(node)
    if (!checked) lowered(ctx, Object.freeze({ ...node, values: node.values.slice(0, 1) }))
    checked = true
    return insertChunks(ctx, node)
  }
  const { driver, context, nested } = host
  const first = await next()

  if (driver.capabilities.transactions !== "interactive") {
    const calls = first
    for (let more = await next(); more.length > 0; more = await next()) calls.push(...more)
    return affectedBy(await host.runAll(calls, options))
  }
  if (reader.done && first.length === 1) {
    return affectedBy(await runSequence(driver, first, options, context))
  }
  // A savepoint takes no options, so there the signal goes to each statement.
  const { signal: _, ...label } = options
  return host.transaction(
    async (tx, inner) => {
      let written = 0
      let sent = 0
      for (let calls = first; calls.length > 0; calls = await next()) {
        written += affectedBy(await runSequence(tx, calls, nested ? options : label, inner, sent))
        sent += calls.length
      }
      return written
    },
    nested ? {} : options,
  )
}

function affectedBy(results: readonly unknown[]): number {
  let affected = 0
  for (const result of results) affected += (result as { affected: number }).affected
  return affected
}
