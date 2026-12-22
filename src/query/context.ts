import type { ASTNode } from "../ast/nodes.ts"
import type { Dialect } from "../dialect/types.ts"
import type { SumakExecutor } from "../driver/execute.ts"
import type { CompileFn } from "../plugin/late-bound.ts"
import type { SoftDeleteFlag } from "../plugin/soft-delete.ts"
import type { AnySchema } from "../schema/define-schema.ts"
import type { CompiledQuery } from "../types.ts"
import type { Draft } from "./draft.ts"
import type { softDeleteOf } from "./soft-delete.ts"

export interface SoftDeleteConfig {
  readonly column: string
  readonly flag: SoftDeleteFlag
  /** Starts the statement; the plugin brings its builder. */
  readonly start: typeof softDeleteOf
}

/** What every builder carries besides its AST node. */
export interface QueryContext {
  readonly dialect: Dialect
  readonly compile: CompileFn
  /** `compile` for a statement whose last step is left out when its text is known. */
  readonly compileDraft?: (draft: Draft) => CompiledQuery
  readonly executor?: SumakExecutor
  readonly schema?: AnySchema
  /** Whether a plugin hides the value of the output or column with this key. */
  readonly masks?: (column: string) => boolean
  /** The statement as it is printed: after hooks, rules and plugins. */
  readonly lower?: (node: ASTNode) => ASTNode
  /** The most values one statement may bind. */
  readonly maxParameters?: number
  /** Resolves the soft-delete column of a table, or throws when the plugin is not configured for it. */
  readonly softDelete?: (table: string) => SoftDeleteConfig
}
