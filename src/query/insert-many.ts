import type { ExpressionNode, InsertNode } from "../ast/nodes.ts"
import { runSequence } from "../driver/batch.ts"
import type { StatementCall } from "../driver/batch.ts"
import type { RunOptions } from "../driver/execute.ts"
import { InvalidArgumentError, NoReturningError, ParameterLimitError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import { echo } from "../utils/quote.ts"
import { executorOf, statementCall } from "./batch-item.ts"
import type { Aliased, ExpressionLike } from "./expression.ts"
import type { Gate } from "./gate.ts"
import type { CanReturn, InsertBuilder, Row, Scope } from "./insert.ts"
import { insertInto } from "./insert.ts"
import type { Merge, Tables, TypeOfColumn, UniqueName } from "./scope.ts"
import type {
  AliasedFields,
  Base,
  FieldTypes,
  InsertRow,
  NoReturning,
  Returned,
  WriteContext,
} from "./write.ts"
import { DEFAULT_NODE } from "./write.ts"

/**
 * What `db.insertMany()` takes besides the rows. The run options cover all the statements
 * together.
 *
 * ```ts
 * import type { InsertManyOptions } from "sumak"
 *
 * const options: InsertManyOptions = { chunkSize: 1000, timeoutMs: 30_000 }
 * const people = [{ name: "Ada", email: "ada@example.com" }]
 * await db.insertMany("users", people, options).exec()
 * ```
 */
export interface InsertManyOptions extends RunOptions {
  /**
   * The most rows of one statement. Default: as many as the parameter limit of the database, the
   * driver and `maxParameters` allow, and at most 1000 on SQL Server.
   */
  chunkSize?: number
}

const isDefault = (node: ExpressionNode | undefined): boolean =>
  node === undefined || (node.type === "raw" && node.sql === "DEFAULT")

/** A row that binds a value for every column any row gives one for. */
function widestRow(node: InsertNode): ExpressionNode[] {
  return node.columns.map(
    (_, c) => node.values.find((row) => !isDefault(row[c]))?.[c] ?? DEFAULT_NODE,
  )
}

/** How many rows fit in one statement, the columns and values the plugins add included. */
function rowsPerStatement(ctx: WriteContext, node: InsertNode, most: number): number {
  const { lower, maxParameters } = ctx
  if (most <= 1 || lower === undefined || maxParameters === undefined) return Math.max(most, 1)
  const row = widestRow(node)
  const parameters = (values: ExpressionNode[][]): number =>
    ctx.dialect.createPrinter().print(lower(Object.freeze({ ...node, values }))).params.length
  const one = parameters([row])
  const perRow = parameters([row, row]) - one
  if (perRow <= 0) return most
  return Math.max(1, Math.min(most, Math.floor((maxParameters - (one - perRow)) / perRow)))
}

/** The statements that insert the rows of `node`, compiled. */
export function insertChunks(
  ctx: WriteContext,
  node: InsertNode,
  chunkSize?: number,
): StatementCall[] {
  const { values } = node
  const compile = (rows: ExpressionNode[][]): StatementCall[] => {
    try {
      return [statementCall(ctx, Object.freeze({ ...node, values: rows }))]
    } catch (error) {
      if (!(error instanceof ParameterLimitError) || rows.length === 1) throw error
      const half = Math.ceil(rows.length / 2)
      return [...compile(rows.slice(0, half)), ...compile(rows.slice(half))]
    }
  }
  const most = Math.min(
    chunkSize ?? Infinity,
    ctx.dialect.capabilities.maxRowsPerValues ?? Infinity,
    values.length,
  )
  if (
    most === values.length &&
    values.length * node.columns.length <= (ctx.maxParameters ?? Infinity)
  ) {
    try {
      return [statementCall(ctx, node)]
    } catch (error) {
      if (!(error instanceof ParameterLimitError) || values.length === 1) throw error
    }
  }
  const size = rowsPerStatement(ctx, node, most)
  const calls: StatementCall[] = []
  for (let from = 0; from < values.length; from += size) {
    calls.push(...compile(values.slice(from, from + size)))
  }
  return calls
}

/** What `db.insertMany()` returns: say what to return, then run it. */
export class InsertManyBuilder<
  DB,
  T extends keyof DB & string,
  Dia extends SQLDialect,
  O = NoReturning,
> {
  readonly #ctx: WriteContext
  readonly #insert: InsertBuilder<DB, T, Dia, unknown>
  readonly #rows: readonly InsertRow<DB[T]>[]
  readonly #options: InsertManyOptions

  /** @internal use `db.insertMany()` */
  constructor(
    ctx: WriteContext,
    insert: InsertBuilder<DB, T, Dia, unknown>,
    rows: readonly InsertRow<DB[T]>[],
    options: InsertManyOptions,
  ) {
    this.#ctx = ctx
    this.#insert = insert
    this.#rows = rows
    this.#options = options
  }

  /**
   * Returns the named columns of the inserted rows. It makes `many()` available.
   *
   * @example
   * ```ts
   * const people = [{ name: "Ada", email: "ada@example.com" }]
   * const ids = await db.insertMany("users", people).returning("id").many()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING "id"
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  returning<K extends UniqueName<Scope<DB, T>>>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    ...names: K[]
  ): InsertManyBuilder<DB, T, Dia, Merge<Base<O>, { [P in K]: TypeOfColumn<Scope<DB, T>, P> }>>
  returning<R extends Record<string, ExpressionLike<unknown>>>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    fields: (tables: Tables<Scope<DB, T>>) => R,
  ): InsertManyBuilder<DB, T, Dia, Merge<Base<O>, FieldTypes<R>>>
  returning<R extends Record<string, ExpressionLike<unknown>>>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    fields: R,
  ): InsertManyBuilder<DB, T, Dia, Merge<Base<O>, FieldTypes<R>>>
  returning<A extends Aliased<unknown, string>[]>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    ...items: A
  ): InsertManyBuilder<DB, T, Dia, Merge<Base<O>, AliasedFields<A>>>
  returning(this: unknown, ...args: unknown[]): unknown {
    const self = this as InsertManyBuilder<DB, T, Dia, O>
    const insert = self.#insert as unknown as { returning(...args: unknown[]): unknown }
    return self.#with(insert.returning(...args))
  }

  /**
   * Returns every column of the inserted rows.
   *
   * @example
   * ```ts
   * const people = [{ name: "Ada", email: "ada@example.com" }]
   * const users = await db.insertMany("users", people).returningAll().many()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING *
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  returningAll(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
  ): InsertManyBuilder<DB, T, Dia, Merge<Base<O>, Row<DB, T>>>
  returningAll(this: unknown): unknown {
    const self = this as InsertManyBuilder<DB, T, Dia, O>
    const insert = self.#insert as unknown as { returningAll(): unknown }
    return self.#with(insert.returningAll())
  }

  /**
   * Inserts the rows and returns how many the statements wrote together.
   *
   * @example
   * ```ts
   * const people = [{ name: "Ada", email: "ada@example.com" }]
   * const { affected } = await db.insertMany("users", people).exec()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2)
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  async exec(): Promise<{ affected: number }> {
    let affected = 0
    for (const result of await this.#run(false)) {
      affected += Array.isArray(result) ? result.length : (result as { affected: number }).affected
    }
    return { affected }
  }

  /**
   * Inserts the rows and returns what `.returning(...)` names, statement after statement in the
   * order of the rows.
   *
   * @example
   * ```ts
   * const people = [{ name: "Ada", email: "ada@example.com" }]
   * const ids = await db.insertMany("users", people).returning("id").many()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING "id"
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  many(this: Returned<O>): Promise<O[]>
  async many(this: unknown): Promise<unknown> {
    return (await (this as InsertManyBuilder<DB, T, Dia, O>).#run(true)).flat(1)
  }

  #with(insert: unknown): unknown {
    return new InsertManyBuilder(
      this.#ctx,
      insert as InsertBuilder<DB, T, Dia, unknown>,
      this.#rows,
      this.#options,
    )
  }

  async #run(rows: boolean): Promise<unknown[]> {
    const exec = executorOf(this.#ctx)
    const driver = exec.driver()
    if (this.#rows.length === 0) return []
    const node = this.#insert.values(this.#rows).build()
    if (rows && node.returning.length === 0) throw new NoReturningError("insert")
    const { chunkSize, ...options } = this.#options
    const calls = insertChunks(this.#ctx, node, chunkSize)
    return calls.length === 1
      ? await runSequence(driver, calls, options, exec.runContext?.())
      : await exec.runAll!(calls, options)
  }
}

export function insertMany<DB, T extends keyof DB & string, Dia extends SQLDialect>(
  ctx: WriteContext,
  table: T,
  rows: readonly InsertRow<DB[T]>[],
  options: InsertManyOptions,
): InsertManyBuilder<DB, T, Dia> {
  const { chunkSize } = options
  if (!Array.isArray(rows)) {
    throw new InvalidArgumentError("db.insertMany() takes an array of rows.")
  }
  if (chunkSize !== undefined && (!Number.isSafeInteger(chunkSize) || chunkSize < 1)) {
    throw new InvalidArgumentError(`chunkSize must be a positive integer, got ${echo(chunkSize)}.`)
  }
  return new InsertManyBuilder<DB, T, Dia>(
    ctx,
    insertInto<DB, T, Dia>(ctx, table) as unknown as InsertBuilder<DB, T, Dia, unknown>,
    rows,
    options,
  )
}
