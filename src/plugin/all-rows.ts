import { injectedBy } from "../ast/injected.ts"
import type { ASTNode, ExpressionNode } from "../ast/nodes.ts"
import { AllRowsError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import { quoteTableRef } from "../utils/identifier.ts"
import { exprSentinel } from "../utils/raw-sentinel.ts"

const TRUE_TEXT = new Set(["true", "1", "1=1"])

function rawIsTrue(sql: string): boolean {
  let text = sql.toLowerCase().replaceAll(/\s+/g, "")
  while (text.startsWith("(") && text.endsWith(")")) text = text.slice(1, -1)
  return TRUE_TEXT.has(text)
}

/** The value of a predicate that does not depend on the row, `undefined` when it does. */
function constantOf(expr: ExpressionNode): boolean | undefined {
  switch (expr.type) {
    case "literal":
      return expr.value === true || expr.value === 1
        ? true
        : expr.value === false || expr.value === 0
          ? false
          : undefined
    case "raw":
      if (expr.exprs?.length === 1 && expr.sql === exprSentinel(0))
        return constantOf(expr.exprs[0]!)
      return expr.params.length === 0 && rawIsTrue(expr.sql) ? true : undefined
    case "unary_op": {
      if (expr.op !== "NOT") return undefined
      const operand = constantOf(expr.operand)
      return operand === undefined ? undefined : !operand
    }
    case "binary_op": {
      if (expr.op !== "AND" && expr.op !== "OR") return undefined
      const left = constantOf(expr.left)
      const right = constantOf(expr.right)
      const decisive = expr.op === "OR"
      if (left === decisive || right === decisive) return decisive
      return left === undefined || right === undefined ? undefined : !decisive
    }
    default:
      return undefined
  }
}

function filtersRows(where: ExpressionNode | undefined): boolean {
  const stack = where ? [where] : []
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.type === "binary_op" && node.op === "AND") {
      stack.push(node.left, node.right)
    } else if (injectedBy(node) === undefined && constantOf(node) !== true) {
      return true
    }
  }
  return false
}

/**
 * An UPDATE or DELETE whose own WHERE filters nothing needs `.allRows()`. Predicates a plugin
 * injected do not count: "every row of this tenant" is still every row the author can reach.
 *
 * @internal
 */
export function assertFiltersRows(node: ASTNode, dialect: SQLDialect): void {
  const statement = node.type === "explain" ? node.statement : node
  if (statement.type !== "update" && statement.type !== "delete") return
  if (statement.allRows || filtersRows(statement.where)) return
  const table = quoteTableRef(statement.table.name, dialect, statement.table.schema)
  throw new AllRowsError({ statement: statement.type === "update" ? "UPDATE" : "DELETE", table })
}
