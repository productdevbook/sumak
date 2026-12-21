import type { ColumnRefNode, ExpressionNode, SelectNode } from "../ast/nodes.ts"
import { ASTWalker } from "../ast/walker.ts"

/**
 * Replaces every `excluded.c` of an upsert, and qualifies the unqualified columns outside nested
 * selects when a qualifier is given.
 *
 * @internal
 */
export class ExcludedRefs extends ASTWalker {
  found = false
  readonly #replace: (ref: ColumnRefNode) => ExpressionNode
  readonly #qualifier: string | undefined
  #depth = 0

  constructor(replace: (ref: ColumnRefNode) => ExpressionNode, qualifier?: string) {
    super()
    this.#replace = replace
    this.#qualifier = qualifier
  }

  override visitSelect(node: SelectNode): SelectNode {
    this.#depth++
    try {
      return super.visitSelect(node)
    } finally {
      this.#depth--
    }
  }

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    if (expr.type === "column_ref") {
      if (expr.table === "excluded") {
        this.found = true
        return this.#replace(expr)
      }
      if (expr.table === undefined && this.#qualifier !== undefined && this.#depth === 0) {
        return Object.freeze({ ...expr, table: this.#qualifier })
      }
    }
    return super.visitExpression(expr)
  }
}
