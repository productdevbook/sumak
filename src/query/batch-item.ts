import type { ASTNode } from "../ast/nodes.ts"
import type { StatementCall } from "../driver/batch.ts"
import { MissingDriverError, resultTransformer } from "../driver/execute.ts"
import type { SumakExecutor } from "../driver/execute.ts"
import { validatedRows } from "../driver/row-validation.ts"
import type { ExecuteResult, Row } from "../driver/types.ts"
import { InvalidArgumentError } from "../errors.ts"
import { deriveResultContext } from "../plugin/result-context.ts"
import { schemaTableKeys } from "../plugin/table-key.ts"
import type { StandardSchemaV1 } from "../schema/standard-schema.ts"
import type { QueryContext } from "./context.ts"

/** The method through which `db.batch()` reads a builder. */
export const BATCH: unique symbol = Symbol("sumak.batch")

/** One statement of a batch; `R` is what it resolves to there. */
export interface BatchEntry<R> {
  readonly __result: R
  readonly ctx: QueryContext
  readonly node: ASTNode
  readonly read: ReadRows
}

/** What a builder does with its decoded rows before it hands them out. */
export interface ReadRows {
  /** The rows were read from the end. */
  readonly reversed?: boolean | undefined
  readonly rowSchema?: StandardSchemaV1 | undefined
}

/** What `db.batch()` takes: a select or a write, with the plugins of the instance it came from. */
export interface BatchItem<R = unknown> {
  [BATCH](): BatchEntry<R>
}

/** What a write resolves to: its rows when it has `.returning(...)`, else what `exec()` gives. */
export type WriteOutcome<O, Result> = [O] extends [never] ? Result : O[]

export type BatchResults<T extends readonly BatchItem[]> = {
  -readonly [I in keyof T]: T[I] extends BatchItem<infer R> ? R : never
}

export function batchEntry<R>(ctx: QueryContext, node: ASTNode, read: ReadRows): BatchEntry<R> {
  return { ctx, node, read } as BatchEntry<R>
}

export function executorOf(ctx: QueryContext): SumakExecutor {
  if (!ctx.executor) throw new MissingDriverError()
  return ctx.executor
}

function returnsRows(node: ASTNode): boolean {
  if (node.type === "select") return true
  return ((node as { returning?: readonly unknown[] }).returning?.length ?? 0) > 0
}

/** Only a plain INSERT reports the id it generated. */
export function plainInsert(node: ASTNode): boolean {
  return (
    node.type === "insert" &&
    (node.insertMode === undefined || node.insertMode === "INSERT") &&
    node.onConflict === undefined &&
    node.onDuplicateKeyUpdate === undefined
  )
}

/** Compiles `node` through the pipeline of `ctx`, ready to run beside other statements. */
export function statementCall(
  ctx: QueryContext,
  node: ASTNode,
  read: ReadRows = {},
): StatementCall {
  const query = ctx.compile(node)
  if (!returnsRows(node)) {
    return {
      query,
      finish: (result) => {
        const { affected, insertId } = result as ExecuteResult
        return insertId !== undefined && plainInsert(node) ? { affected, insertId } : { affected }
      },
    }
  }
  const given = () => deriveResultContext(node, schemaTableKeys(ctx.schema))
  const transform = resultTransformer(executorOf(ctx), given, query)
  return {
    query,
    transform,
    finish: (result) => {
      const rows = result as Row[]
      return validatedRows(read.rowSchema, read.reversed ? rows.toReversed() : rows)
    },
  }
}

export function batchCalls(items: readonly BatchItem[]): StatementCall[] {
  const entries = items.map((item) => {
    const method = (item as Partial<BatchItem> | null | undefined)?.[BATCH]
    if (typeof method !== "function") {
      throw new InvalidArgumentError("db.batch() takes an array of selects and writes.")
    }
    return method.call(item)
  })
  return entries.map(({ ctx, node, read }) => statementCall(ctx, node, read))
}
