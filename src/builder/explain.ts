import type { ExplainNode } from "../ast/nodes.ts"
import type { RunOptions, SumakExecutor } from "../driver/execute.ts"
import { runQuery, MissingDriverError } from "../driver/execute.ts"
import { InternalError } from "../errors.ts"
import type { CompileFn } from "../plugin/late-bound.ts"
import type { Printer, PrintOptions } from "../printer/types.ts"
import type { CompiledQuery } from "../types.ts"
import type { CompiledQueryFn } from "./compiled.ts"
import { compileQuery } from "./compiled.ts"

/**
 * Wraps a pre-built `ExplainNode` with the same builder surface
 * (`.build()` / `.compile(printer)` / `.toSQL()`) as every DML builder.
 * Returned from `.explain(...)` on SELECT/INSERT/UPDATE/DELETE builders
 * so callers don't have to destructure a bare `{ build, compile }` object.
 */
export class ExplainBuilder {
  /** @internal */
  readonly _node: ExplainNode
  /** @internal */
  readonly _printer?: Printer
  /** @internal */
  readonly _compile?: CompileFn
  /** @internal */
  readonly _executor?: SumakExecutor

  constructor(node: ExplainNode, printer?: Printer, compile?: CompileFn, executor?: SumakExecutor) {
    this._node = node
    this._printer = printer
    this._compile = compile
    this._executor = executor
  }

  /**
   * Run the EXPLAIN and return the plan.
   *
   * The rows are whatever the engine prints, which differs per dialect and per
   * option — `Record<string, unknown>` rather than a shape that would only be
   * right for one of them. Result plugins are deliberately not applied: a query
   * plan is not a row of your table.
   */
  async many(options?: RunOptions): Promise<Record<string, unknown>[]> {
    if (!this._executor) {
      throw new MissingDriverError()
    }
    return await runQuery(
      this._executor.driver(),
      this.toSQL(),
      (rows) => rows,
      options,
      this._executor.runContext?.(),
    )
  }

  build(): ExplainNode {
    return this._node
  }

  compile(printer: Printer): CompiledQuery {
    return printer.print(this._node)
  }

  toSQL(options?: { pretty?: boolean }): CompiledQuery {
    return this.#print({ pretty: options?.pretty === true })
  }

  /** The EXPLAIN as text with every value written into it. For reading, not for execution. */
  toDebugSQL(): string {
    return this.#print({ inline: true }).sql
  }

  #print(options: PrintOptions): CompiledQuery {
    if (this._compile) return this._compile(this._node, undefined, options)
    if (!this._printer) {
      throw new InternalError("explain().toSQL() has no printer")
    }
    return this._printer.print(this._node, options)
  }

  /**
   * Pre-compile the SQL with placeholders. See `TypedSelectBuilder.toCompiled()`.
   *
   * There is no executor behind this builder, so the compiled query carries the
   * SQL and fills parameters but cannot run itself.
   */
  toCompiled<P extends Record<string, unknown> = Record<string, unknown>>(): CompiledQueryFn<P> {
    if (!this._printer) {
      throw new InternalError("explain().toCompiled() has no printer")
    }
    return compileQuery<P>(this.build(), this._printer, this._compile)
  }
}
