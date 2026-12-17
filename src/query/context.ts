import type { ASTNode } from "../ast/nodes.ts"
import type { Dialect } from "../dialect/types.ts"
import type { SumakExecutor } from "../driver/execute.ts"
import type { SoftDeleteFlag } from "../plugin/soft-delete.ts"
import type { AnySchema } from "../schema/define-schema.ts"
import type { CompiledQuery } from "../types.ts"

export interface SoftDeleteConfig {
  readonly column: string
  readonly flag: SoftDeleteFlag
}

/** What every builder carries besides its AST node. */
export interface QueryContext {
  readonly dialect: Dialect
  readonly compile: (node: ASTNode) => CompiledQuery
  readonly executor?: SumakExecutor
  readonly schema?: AnySchema
  /** Resolves the soft-delete column of a table, or throws when the plugin is not configured for it. */
  readonly softDelete?: (table: string) => SoftDeleteConfig
}
