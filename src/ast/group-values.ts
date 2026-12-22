import type { ExpressionNode, SelectNode } from "./nodes.ts"
import { outputName, withoutAlias } from "./output-name.ts"
import { sameExpression } from "./same-expression.ts"
import { ASTWalker } from "./walker.ts"

class FindValues extends ASTWalker {
  found = false
  shared = false

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    if (expr.type === "param" || (expr.type === "raw" && expr.params.length > 0)) {
      this.found = true
      this.shared = expr.repeat !== undefined
    }
    return this.found ? expr : super.visitExpression(expr)
  }
}

export function bindsValue(expr: ExpressionNode): boolean {
  if (expr.type === "column_ref") return false
  const values = new FindValues()
  values.visitExpression(expr)
  return values.found
}

/** Whether `shareGroupValues()` marked the values of the expression. */
export function sharesValue(expr: ExpressionNode): boolean {
  if (expr.type === "column_ref") return false
  const values = new FindValues()
  values.visitExpression(expr)
  return values.shared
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

function expressionOf(item: ExpressionNode, node: SelectNode): ExpressionNode {
  const output =
    item.type === "column_ref" && item.table === undefined
      ? node.columns.find((c) => c.type !== "column_ref" && outputName(c) === item.column)
      : undefined
  return withoutAlias(output ?? item)
}

/**
 * The expressions of GROUP BY that are more than a column; a name stands for the output it names. A
 * value alone is none: it equals every other use of the value, whose type may differ.
 */
export function groupedExpressions(node: SelectNode): ExpressionNode[] {
  return node.groupBy
    .flatMap((item) => (item.type === "grouping" ? item.sets.flat() : [item]))
    .map((item) => expressionOf(item, node))
    .filter((e) => e.type !== "param" && e.type !== "literal" && e.type !== "column_ref")
}

/** The outputs and keys that DISTINCT and DISTINCT ON compare ORDER BY with. */
function distinctExpressions(node: SelectNode): ExpressionNode[] {
  if (!node.orderBy.some((o) => bindsValue(o.expr))) return []
  const keys = (node.distinctOn ?? []).map((item) => expressionOf(item, node))
  if (node.distinct) keys.push(...node.columns.map(withoutAlias))
  return keys.filter((e) => e.type !== "param")
}

/**
 * Marks the values in the expressions of GROUP BY and DISTINCT and in their copies in the rest of the
 * statement as one value each. PostgreSQL and SQL Server take `f(x, $1)` and `f(x, $2)` for two
 * expressions, whatever is bound, and refuse a copy as a column that is not grouped.
 */
export function shareGroupValues(node: SelectNode): SelectNode {
  if (node.groupBy.length === 0 && !node.distinct && node.distinctOn === undefined) return node
  const keys = [...groupedExpressions(node), ...distinctExpressions(node)]
    .filter(bindsValue)
    .map((expr) => ({ expr, marked: new MarkValues().visitExpression(expr) }))
  return keys.length === 0 ? node : new ShareValues(keys).visitSelect(node)
}
