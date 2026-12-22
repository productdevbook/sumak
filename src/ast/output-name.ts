import type { ExpressionNode } from "./nodes.ts"

/** The name an item of a select list gives its column, when it gives one. */
export function outputName(expr: ExpressionNode): string | undefined {
  switch (expr.type) {
    case "column_ref":
      return expr.alias ?? expr.column
    case "aliased_expr":
    case "function_call":
    case "window_function":
    case "json_access":
    case "date_interval":
    case "full_text_search":
      return expr.alias
    default:
      return undefined
  }
}

/** The expression of an output, without its name. */
export function withoutAlias(expr: ExpressionNode): ExpressionNode {
  if (expr.type === "aliased_expr") return expr.expr
  return "alias" in expr && expr.alias !== undefined ? { ...expr, alias: undefined } : expr
}
