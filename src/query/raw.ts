import type { ExpressionNode } from "../ast/nodes.ts"
import {
  runExecute,
  runFirst,
  runOne,
  runQuery,
  runStream,
  resultTransformer,
  MissingDriverError,
} from "../driver/execute.ts"
import type { OneOptions, RunOptions, StreamOptions, SumakExecutor } from "../driver/execute.ts"
import { assertStandardSchema, validatedRow, validatedRows } from "../driver/row-validation.ts"
import { assertLabel } from "../driver/statement.ts"
import type { ExecuteResult } from "../driver/types.ts"
import type { StandardSchemaOutput, StandardSchemaV1 } from "../schema/standard-schema.ts"
import type { CompiledQuery } from "../types.ts"
import type { QueryContext } from "./context.ts"

/** A statement written as an `sql` template: run it as it is. Values in the template are bound as parameters. */
export class RawStatement<R> {
  readonly #ctx: QueryContext
  readonly #node: ExpressionNode
  readonly #rowSchema: StandardSchemaV1 | undefined

  constructor(ctx: QueryContext, node: ExpressionNode, rowSchema?: StandardSchemaV1) {
    this.#ctx = ctx
    this.#node = node
    this.#rowSchema = rowSchema
  }

  build(): ExpressionNode {
    return this.#node
  }

  /**
   * Names the statement in query events, logs and spans, and with `sumak({ sqlComments: true })`
   * in a comment before the text sent. The run option `label` wins over it.
   *
   * @example
   * ```ts
   * db.raw`SELECT 1 AS "one"`.label("health.check").toSQL()
   * // SELECT 1 AS "one"
   * ```
   */
  label(name: string): RawStatement<R> {
    return new RawStatement<R>(
      this.#ctx,
      Object.freeze({ ...this.#node, label: assertLabel(name) }),
      this.#rowSchema,
    )
  }

  /**
   * Compiles the statement to `{ sql, params }`. Nothing is sent to the database.
   *
   * @example
   * ```ts
   * db.raw`SELECT name FROM users WHERE id = ${1}`.toSQL()
   * // SELECT name FROM users WHERE id = $1
   * // params: [1]
   * ```
   */
  toSQL(options?: { pretty?: boolean }): CompiledQuery {
    return this.#ctx.compile(this.#node, undefined, { pretty: options?.pretty === true })
  }

  /**
   * The statement as text with every value written into it, for a log or a database console. Do
   * not execute it: run the statement itself, which binds its values.
   *
   * @example
   * ```ts
   * db.raw`SELECT name FROM users WHERE name = ${"O'Brien"}`.toDebugSQL()
   * // SELECT name FROM users WHERE name = 'O''Brien'
   * ```
   */
  toDebugSQL(): string {
    return this.#ctx.compile(this.#node, undefined, { inline: true }).sql
  }

  /**
   * Checks every row against a Standard Schema (zod, valibot, arktype, `sumak/validate`) before it
   * is returned, and returns what the schema makes of it. A row the schema refuses throws
   * `ResultValidationError`.
   *
   * @example
   * ```ts
   * import { z } from "zod"
   *
   * const rows = await db.raw`SELECT version() AS version`
   *   .validateWith(z.object({ version: z.string() }))
   *   .many()
   * ```
   */
  validateWith<V extends StandardSchemaV1>(schema: V): RawStatement<StandardSchemaOutput<V>> {
    assertStandardSchema(schema)
    return new RawStatement<StandardSchemaOutput<V>>(this.#ctx, this.#node, schema)
  }

  async many(options?: RunOptions): Promise<R[]> {
    const exec = this.#executor()
    const rows = await runQuery(
      exec.driver(),
      this.toSQL(),
      resultTransformer(exec, { raw: true }),
      options,
      exec.runContext?.(),
    )
    return (await validatedRows(this.#rowSchema, rows)) as unknown as R[]
  }

  async one(options?: OneOptions): Promise<R> {
    const exec = this.#executor()
    const row = await runOne(
      exec.driver(),
      this.toSQL(),
      resultTransformer(exec, { raw: true }),
      options,
      exec.runContext?.(),
    )
    return (await validatedRow(this.#rowSchema, row, 0)) as unknown as R
  }

  async first(options?: RunOptions): Promise<R | null> {
    const exec = this.#executor()
    const row = await runFirst(
      exec.driver(),
      this.toSQL(),
      resultTransformer(exec, { raw: true }),
      options,
      exec.runContext?.(),
    )
    return (row && (await validatedRow(this.#rowSchema, row, 0))) as unknown as R | null
  }

  /**
   * Runs the statement and yields its rows one at a time. The driver must be able to stream.
   *
   * @example
   * ```ts
   * const ids = db.raw<{ id: number }>`SELECT generate_series(1, 100000) AS "id"`
   * for await (const { id } of ids.stream({ batchSize: 1000 })) console.log(id)
   * // SELECT generate_series(1, 100000) AS "id"
   * ```
   */
  stream(options?: StreamOptions): AsyncIterable<R> {
    const exec = this.#executor()
    exec.assertStreamable?.()
    return this.#rows(exec, options)
  }

  async *#rows(exec: SumakExecutor, options?: StreamOptions): AsyncIterable<R> {
    let index = 0
    for await (const row of runStream(
      exec.driver(),
      this.toSQL(),
      resultTransformer(exec, { raw: true }),
      options,
      exec.runContext?.(),
    )) {
      yield (await validatedRow(this.#rowSchema, row, index++)) as unknown as R
    }
  }

  async exec(options?: RunOptions): Promise<ExecuteResult> {
    const exec = this.#executor()
    return await runExecute(exec.driver(), this.toSQL(), options, exec.runContext?.())
  }

  #executor(): SumakExecutor {
    const exec = this.#ctx.executor
    if (!exec) {
      throw new MissingDriverError()
    }
    return exec
  }
}
