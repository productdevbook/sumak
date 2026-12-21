import type { ASTNode, ExpressionNode, SelectNode } from "../ast/nodes.ts"
import type { RewriteRule } from "./types.ts"

/**
 * Remove redundant subquery wrapping when a subquery in FROM
 * is a simple SELECT * with no additional clauses.
 *
 * Before: `SELECT * FROM (SELECT * FROM users) AS u`
 * After:  `SELECT * FROM users`
 */
export const subqueryFlattening: RewriteRule = {
  name: "subquery-flattening",

  match(node: ASTNode): boolean {
    if (node.type !== "select") return false
    const s = node as SelectNode
    if (!s.from || s.from.type !== "subquery") return false
    const inner = s.from.query
    // Only flatten when the inner FROM is a plain table. Flattening a
    // nested subquery or graph_table would either lose the outer alias
    // or require rewriting GRAPH_TABLE semantics — not worth the
    // complexity for a rule that just peels trivial wrappers.
    if (!inner.from || inner.from.type !== "table_ref") return false
    return (
      inner.joins.length === 0 &&
      !inner.where &&
      !inner.having &&
      inner.groupBy.length === 0 &&
      !inner.limit &&
      !inner.offset &&
      !inner.setOp &&
      inner.ctes.length === 0 &&
      !inner.distinct &&
      !inner.options &&
      isSelectStar(inner)
    )
  },

  apply(node: ASTNode): ASTNode {
    const s = node as SelectNode
    if (!s.from || s.from.type !== "subquery") return node
    const inner = s.from.query
    if (!inner.from || inner.from.type !== "table_ref") return node
    // Preserve the outer subquery alias — dropping it would unbind any
    // column references qualified by the outer name. `SELECT u.name FROM
    // (SELECT * FROM users) AS u` should flatten to `SELECT u.name FROM
    // users AS u`, not `SELECT u.name FROM users`.
    if (s.from.alias) {
      return { ...s, from: { ...inner.from, alias: s.from.alias } }
    }
    return { ...s, from: inner.from }
  },
}

/**
 * Merge consecutive WHERE conditions that are just literal true.
 * After normalization, this removes vestigial `WHERE true` from plugins.
 */
export const removeWhereTrue: RewriteRule = {
  name: "remove-where-true",

  match(node: ASTNode): boolean {
    if (node.type === "select" || node.type === "update" || node.type === "delete") {
      const n = node as { where?: ExpressionNode }
      return n.where?.type === "literal" && n.where.value === true
    }
    return false
  },

  apply(node: ASTNode): ASTNode {
    return { ...node, where: undefined } as ASTNode
  },
}

function isSelectStar(node: SelectNode): boolean {
  return node.columns.length === 1 && node.columns[0].type === "star" && !node.columns[0].table
}
