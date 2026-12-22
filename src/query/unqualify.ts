import type { ASTNode, ExpressionNode, SelectNode } from "../ast/nodes.ts"
import { ASTWalker } from "../ast/walker.ts"

/**
 * `expr` without the qualifier `alias`: a column, and a `*` in an UPDATE or a DELETE, whose
 * RETURNING has no other table. `expr` itself when it is neither.
 */
export function bareOf(
  expr: ExpressionNode,
  alias: string,
  statement: ASTNode["type"],
): ExpressionNode {
  if (expr.type === "column_ref") {
    return expr.table === alias ? { ...expr, table: undefined } : expr
  }
  return expr.type === "star" &&
    expr.table === alias &&
    (statement === "update" || statement === "delete")
    ? { type: "star", table: undefined }
    : expr
}

class Unqualify extends ASTWalker {
  readonly #alias: string
  readonly #root: ASTNode

  constructor(alias: string, root: ASTNode) {
    super()
    this.#alias = alias
    this.#root = root
  }

  override visitSelect(node: SelectNode): SelectNode {
    return node === this.#root ? super.visitSelect(node) : node
  }

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    // The text around an embedded column can open a SELECT, where the bare name is another table's.
    if (expr.type === "raw") return expr
    const bare = bareOf(expr, this.#alias, this.#root.type)
    return bare === expr ? super.visitExpression(expr) : Object.freeze(bare)
  }
}

/**
 * Drops the qualifier `alias` from every column of one statement or expression whose only source it
 * is. It stops at nested SELECTs: those were finished by their own builders, and a column in them
 * that names an outer table is a correlation that has to stay qualified.
 */
export function unqualify<N extends ASTNode>(node: N, alias: string): N {
  return new Unqualify(alias, node).visitNode(node) as N
}
