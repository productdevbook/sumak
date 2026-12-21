import type { ExpressionNode } from "../ast/nodes.ts"
import {
  runExecute,
  runFirst,
  runOne,
  runQuery,
  resultTransformer,
  MissingDriverError,
} from "../driver/execute.ts"
import type { OneOptions, RunOptions, SumakExecutor } from "../driver/execute.ts"
import { assertLabel } from "../driver/statement.ts"
import type { ExecuteResult } from "../driver/types.ts"
import type { CompiledQuery } from "../types.ts"
import type { QueryContext } from "./context.ts"

/** A statement written as an `sql` template: run it as it is. Values in the template are bound as parameters. */
export class RawStatement<R extends Readonly<Record<string, unknown>>> {
  readonly #ctx: QueryContext
  readonly #node: ExpressionNode

  constructor(ctx: QueryContext, node: ExpressionNode) {
    this.#ctx = ctx
    this.#node = node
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

  async many(options?: RunOptions): Promise<R[]> {
    const exec = this.#executor()
    return (await runQuery(
      exec.driver(),
      this.toSQL(),
      resultTransformer(exec, { raw: true }),
      options,
      exec.runContext?.(),
    )) as unknown as R[]
  }

  async one(options?: OneOptions): Promise<R> {
    const exec = this.#executor()
    return (await runOne(
      exec.driver(),
      this.toSQL(),
      resultTransformer(exec, { raw: true }),
      options,
      exec.runContext?.(),
    )) as unknown as R
  }

  async first(options?: RunOptions): Promise<R | null> {
    const exec = this.#executor()
    return (await runFirst(
      exec.driver(),
      this.toSQL(),
      resultTransformer(exec, { raw: true }),
      options,
      exec.runContext?.(),
    )) as unknown as R | null
  }

  async exec(options?: RunOptions): Promise<ExecuteResult> {
    const exec = this.#executor()
    return runExecute(exec.driver(), this.toSQL(), options, exec.runContext?.())
  }

  #executor(): SumakExecutor {
    const exec = this.#ctx.executor
    if (!exec) {
      throw new MissingDriverError()
    }
    return exec
  }
}
