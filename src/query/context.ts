import type { Dialect } from "../dialect/types.ts"
import type { SumakExecutor } from "../driver/execute.ts"
import type { CompileFn } from "../plugin/late-bound.ts"
import type { SoftDeleteFlag } from "../plugin/soft-delete.ts"
import type { AnySchema } from "../schema/define-schema.ts"

export interface SoftDeleteConfig {
  readonly column: string
  readonly flag: SoftDeleteFlag
}

/** What every builder carries besides its AST node. */
export interface QueryContext {
  readonly dialect: Dialect
  readonly compile: CompileFn
  readonly executor?: SumakExecutor
  readonly schema?: AnySchema
  /** Whether a plugin hides the value of the output or column with this key. */
  readonly masks?: (column: string) => boolean
  /** Resolves the soft-delete column of a table, or throws when the plugin is not configured for it. */
  readonly softDelete?: (table: string) => SoftDeleteConfig
}
