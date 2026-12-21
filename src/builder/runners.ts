import type { ASTNode } from "../ast/nodes.ts"
import type { RunOptions, SumakExecutor } from "../driver/execute.ts"
import {
  bounded,
  resultTransformer,
  runExecute,
  runFirst,
  runOne,
  runQuery,
} from "../driver/execute.ts"
import { validatedRow, validatedRows, withRowSchema } from "../driver/row-validation.ts"
import { InternalError } from "../errors.ts"
import type { CompileFn } from "../plugin/late-bound.ts"
import { deriveResultContext } from "../plugin/result-context.ts"
import type { Printer } from "../printer/types.ts"
import type { StandardSchemaV1 } from "../schema/standard-schema.ts"
import type { CompiledQuery } from "../types.ts"
import type { CompiledQueryFn, CompiledRunners } from "./compiled.ts"
import { compileQuery } from "./compiled.ts"

/**
 * How a compiled query reaches the driver, built once from the AST it was
 * compiled from.
 *
 * The result context is derived here rather than per call. The uncompiled
 * helpers derive it every time and build the AST twice on the way — once for
 * the context and once inside `toSQL()` — which is the cost this whole layer
 * exists to remove.
 */
export function runnersFor<P extends Record<string, unknown>, Row>(
  executor: SumakExecutor,
  ast: ASTNode,
  printer: Printer,
  compile: CompileFn | undefined,
  rowSchema?: StandardSchemaV1,
): (
  bind: (params: P) => CompiledQuery,
  statementName: string | undefined,
) => CompiledRunners<P, Row> {
  const ctx = deriveResultContext(ast)
  const limited = new Map<number, CompiledQueryFn<P, Row> | null>()
  const limitedBy = (n: number): CompiledQueryFn<P, Row> | null => {
    let fn = limited.get(n)
    if (fn === undefined) {
      const node = bounded(ast, n)
      fn = node === ast ? null : compileQuery<P, Row>(node, printer, compile)
      limited.set(n, fn)
    }
    return fn
  }
  const rowsOf = (
    n: number,
    bind: (params: P) => CompiledQuery,
    statementName: string | undefined,
  ): { bind: (params: P) => CompiledQuery; statementName: string | undefined } => {
    const fn = limitedBy(n)
    if (fn === null) return { bind, statementName }
    const fixed = Object.getOwnPropertyDescriptor(fn, "sql")?.value !== undefined
    return {
      bind: fn as unknown as (params: P) => CompiledQuery,
      statementName: fixed ? fn.statementName : undefined,
    }
  }
  return (bind, statementName) => {
    // Carried on every call so the driver can keep the statement prepared. The
    // SQL text behind this name is fixed, so there is nothing to invalidate; a
    // query compiled per call has no name because its text can change.
    const withName = <T extends RunOptions>(options?: T) => ({
      ...options,
      statementName,
    })
    return {
      many: async (params, options) => {
        const rows = await runQuery(
          executor.driver(),
          bind(params),
          resultTransformer(executor, ctx),
          withName(options),
          executor.runContext?.(),
        )
        return (await validatedRows(rowSchema, rows)) as unknown as Row[]
      },
      one: async (params, options) => {
        const by = rowsOf(2, bind, statementName)
        const row = await runOne(
          executor.driver(),
          by.bind(params),
          resultTransformer(executor, ctx),
          { ...options, statementName: by.statementName },
          executor.runContext?.(),
        )
        return (await validatedRow(rowSchema, row, 0)) as unknown as Row
      },
      first: async (params, options) => {
        const by = rowsOf(1, bind, statementName)
        const row = await runFirst(
          executor.driver(),
          by.bind(params),
          resultTransformer(executor, ctx),
          { ...options, statementName: by.statementName },
          executor.runContext?.(),
        )
        return (row && (await validatedRow(rowSchema, row, 0))) as unknown as Row | null
      },
      run: async (params, options) =>
        (
          await runExecute(
            executor.driver(),
            bind(params),
            withName(options),
            executor.runContext?.(),
          )
        ).affected,
    }
  }
}

/**
 * The two halves every builder repeats: compile an AST this builder already
 * produced, and hand back a compiled query wired to run.
 *
 * Extracted because it was written out nine times, and the ninth copy is where
 * the executor gets forgotten.
 */
export function compileNode(
  ast: ASTNode,
  entryPoint: string,
  printer: Printer | undefined,
  compile: ((node: ASTNode) => CompiledQuery) | undefined,
): CompiledQuery {
  if (compile) return compile(ast)
  if (!printer) {
    throw new InternalError(`toSQL() has no printer; ${entryPoint} did not wire one`)
  }
  return printer.print(ast)
}

export function compiledFor<P extends Record<string, unknown>, Row>(
  ast: ASTNode,
  entryPoint: string,
  printer: Printer | undefined,
  compile: CompileFn | undefined,
  executor: SumakExecutor | undefined,
  rowSchema?: StandardSchemaV1,
): CompiledQueryFn<P, Row> {
  if (!printer) {
    throw new InternalError(`toCompiled() has no printer; ${entryPoint} did not wire one`)
  }
  const fn =
    executor === undefined
      ? compileQuery<P, Row>(ast, printer, compile)
      : compileQuery<P, Row>(
          ast,
          printer,
          compile,
          runnersFor<P, Row>(executor, ast, printer, compile, rowSchema),
        )
  return withRowSchema(fn, rowSchema)
}
