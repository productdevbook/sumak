import type { ExpressionNode, SelectNode } from "./nodes.ts"
import { outputName, withoutAlias } from "./output-name.ts"
import { sameExpression } from "./same-expression.ts"
import { ASTWalker } from "./walker.ts"

class FindValues extends ASTWalker {
  found = false

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    if (expr.type === "param" || (expr.type === "raw" && expr.params.length > 0)) this.found = true
    return this.found ? expr : super.visitExpression(expr)
  }
}

export function bindsValue(expr: ExpressionNode): boolean {
  if (expr.type === "column_ref") return false
  const values = new FindValues()
  values.visitExpression(expr)
  return values.found
}

/** Gives each value a mark of its own, which every use of the marked expression then shares. */
class MarkValues extends ASTWalker {
  override visitExpression(expr: ExpressionNode): ExpressionNode {
    if (expr.type === "param") return Object.freeze({ ...expr, repeat: Object.freeze({}) })
    const visited = super.visitExpression(expr)
    if (visited.type !== "raw" || visited.params.length === 0) return visited
    return { ...visited, repeat: Object.freeze({}) }
  }
}

interface Key {
  readonly expr: ExpressionNode
  readonly marked: ExpressionNode
}

class ShareValues extends ASTWalker {
  readonly #keys: readonly Key[]
  #entered = false

  constructor(keys: readonly Key[]) {
    super()
    this.#keys = keys
  }

  override visitSelect(node: SelectNode): SelectNode {
    if (this.#entered) return node
    this.#entered = true
    return super.visitSelect(node)
  }

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    const plain = withoutAlias(expr)
    const key = this.#keys.find((k) => sameExpression(k.expr, plain))
    if (key === undefined) return super.visitExpression(expr)
    if (expr === plain) return key.marked
    return expr.type === "aliased_expr"
      ? { ...expr, expr: key.marked }
      : ({ ...key.marked, alias: outputName(expr) } as ExpressionNode)
  }
}

/**
 * The expressions of GROUP BY that bind a value; a name stands for the output it names. A value alone
 * is none: it equals every other use of the value, whose type may differ.
 */
function keysOf(node: SelectNode): Key[] {
  const keys: Key[] = []
  for (const item of node.groupBy) {
    for (const part of item.type === "grouping" ? item.sets.flat() : [item]) {
      const output =
        part.type === "column_ref" && part.table === undefined
          ? node.columns.find((c) => c.type !== "column_ref" && outputName(c) === part.column)
          : undefined
      const expr = withoutAlias(output ?? part)
      if (expr.type !== "param" && bindsValue(expr))
        keys.push({ expr, marked: new MarkValues().visitExpression(expr) })
    }
  }
  return keys
}

/**
 * Marks the values in the expressions of GROUP BY and in their copies in the select list, HAVING and
 * ORDER BY as one value each. PostgreSQL and SQL Server take `f(x, $1)` and `f(x, $2)` for two
 * expressions, whatever is bound, and refuse a copy as a column that is not grouped.
 */
export function shareGroupValues(node: SelectNode): SelectNode {
  if (node.groupBy.length === 0) return node
  const keys = keysOf(node)
  return keys.length === 0 ? node : new ShareValues(keys).visitSelect(node)
}

/**
 * GROUP BY and ORDER BY with the place of an output instead of a copy of it that binds a value.
 * MySQL binds each copy apart and sees two expressions when the statement is prepared.
 */
export function groupByPlace(node: SelectNode): SelectNode {
  if (node.groupBy.length === 0 || keysOf(node).length === 0) return node
  const starred = node.columns.findIndex((c) => c.type === "star")
  const outputs = (starred < 0 ? node.columns : node.columns.slice(0, starred)).map(withoutAlias)
  const placed = (expr: ExpressionNode): ExpressionNode => {
    if (!bindsValue(expr)) return expr
    const at = outputs.findIndex((output) => sameExpression(output, expr))
    return at < 0 ? expr : { type: "literal", value: at + 1 }
  }
  return {
    ...node,
    groupBy: node.groupBy.map((item) =>
      item.type === "grouping"
        ? { ...item, sets: item.sets.map((s) => s.map(placed)) }
        : placed(item),
    ),
    orderBy: node.setOp
      ? node.orderBy
      : node.orderBy.map((o) => (o.nulls === undefined ? { ...o, expr: placed(o.expr) } : o)),
  }
}
