import type { ExpressionNode } from "../ast/nodes.ts"
import {
  runExecute,
  runFirst,
  runOne,
  runQuery,
  listenerFor,
  resultTransformer,
} from "../driver/execute.ts"
import type { SumakExecutor } from "../driver/execute.ts"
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

  toSQL(): CompiledQuery {
    return this.#ctx.compile(this.#node)
  }

  async many(options?: { signal?: AbortSignal }): Promise<R[]> {
    const exec = this.#executor()
    return (await runQuery(
      exec.driver(),
      this.toSQL(),
      resultTransformer(exec),
      options,
      listenerFor(exec),
    )) as unknown as R[]
  }

  async one(options?: { signal?: AbortSignal }): Promise<R> {
    const exec = this.#executor()
    return (await runOne(
      exec.driver(),
      this.toSQL(),
      resultTransformer(exec),
      options,
      listenerFor(exec),
    )) as unknown as R
  }

  async first(options?: { signal?: AbortSignal }): Promise<R | null> {
    const exec = this.#executor()
    return (await runFirst(
      exec.driver(),
      this.toSQL(),
      resultTransformer(exec),
      options,
      listenerFor(exec),
    )) as unknown as R | null
  }

  async exec(options?: { signal?: AbortSignal }): Promise<ExecuteResult> {
    const exec = this.#executor()
    return runExecute(exec.driver(), this.toSQL(), options, listenerFor(exec))
  }

  #executor(): SumakExecutor {
    const exec = this.#ctx.executor
    if (!exec) {
      throw new Error(
        "Running a statement needs an executor: create the instance with sumak({ driver }).",
      )
    }
    return exec
  }
}
