import type { ExpressionNode } from "../ast/nodes.ts"

const DETERMINISTIC_FUNCTIONS: ReadonlySet<string> = new Set([
  "COUNT",
  "SUM",
  "AVG",
  "MIN",
  "MAX",
  "UPPER",
  "LOWER",
  "CONCAT",
  "SUBSTRING",
  "TRIM",
  "LTRIM",
  "RTRIM",
  "LENGTH",
  "CHAR_LENGTH",
  "REPLACE",
  "POSITION",
  "REVERSE",
  "ABS",
  "ROUND",
  "CEIL",
  "CEILING",
  "FLOOR",
  "POWER",
  "SQRT",
  "GREATEST",
  "LEAST",
  "MOD",
  "LN",
  "LOG",
  "LOG10",
  "EXP",
  "SIGN",
  "PI",
  "DEGREES",
  "RADIANS",
  "SIN",
  "COS",
  "TAN",
  "COALESCE",
  "NULLIF",
  "EXTRACT",
  "DATE_TRUNC",
  "JSON_VALUE",
  "JSON_QUERY",
  "JSON_EXISTS",
])

/**
 * True when evaluating the expression twice in one row gives the same value, so a printer may write
 * it more than once. Raw SQL, subqueries, window functions and functions that are not known to be
 * deterministic are not repeatable.
 *
 * @internal
 */
export function isRepeatable(node: ExpressionNode): boolean {
  switch (node.type) {
    case "column_ref":
    case "literal":
    case "param":
      return true
    case "aliased_expr":
    case "cast":
    case "is_null":
    case "is_json":
    case "json_access":
    case "date_interval":
      return isRepeatable(node.expr)
    case "unary_op":
      return isRepeatable(node.operand)
    case "binary_op":
      return isRepeatable(node.left) && isRepeatable(node.right)
    case "between":
      return isRepeatable(node.expr) && isRepeatable(node.low) && isRepeatable(node.high)
    case "in":
      return (
        Array.isArray(node.values) && isRepeatable(node.expr) && node.values.every(isRepeatable)
      )
    case "case":
      return (
        (node.operand === undefined || isRepeatable(node.operand)) &&
        node.whens.every((w) => isRepeatable(w.condition) && isRepeatable(w.result)) &&
        (node.else_ === undefined || isRepeatable(node.else_))
      )
    case "function_call":
      return (
        DETERMINISTIC_FUNCTIONS.has(node.name.toUpperCase()) &&
        node.args.every((arg) => arg.type === "star" || isRepeatable(arg)) &&
        (node.filter === undefined || isRepeatable(node.filter))
      )
    default:
      return false
  }
}
