import type { ASTNode } from "../ast/nodes.ts"
import type { Dialect } from "../dialect/types.ts"
import type { SumakExecutor } from "../driver/execute.ts"
import type { CompiledQuery } from "../types.ts"

/** What every builder carries besides its AST node. */
export interface QueryContext {
  readonly dialect: Dialect
  readonly compile: (node: ASTNode) => CompiledQuery
  readonly executor?: SumakExecutor
}
