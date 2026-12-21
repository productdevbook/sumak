import type { ExpressionNode } from "../ast/nodes.ts"
import { InvalidExpressionError } from "../errors.ts"

const DETERMINISTIC_FUNCTIONS: ReadonlySet<string> = new Set([
  "COUNT",
  "SUM",
  "AVG",
  "MIN",
  "MAX",
  "STDDEV",
  "STDDEV_POP",
  "STDDEV_SAMP",
  "VARIANCE",
  "VAR_POP",
  "VAR_SAMP",
  "GROUPING",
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
  "LPAD",
  "RPAD",
  "LEFT",
  "RIGHT",
  "REPEAT",
  "CONCAT_WS",
  "ABS",
  "ROUND",
  "TRUNC",
  "ATAN2",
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

function optional(node: ExpressionNode | undefined): boolean {
  return node === undefined || isRepeatable(node)
}

/** Whether `node` gives the same value each time it is written into one statement. @internal */
export function isRepeatable(node: ExpressionNode): boolean {
  switch (node.type) {
    case "column_ref":
    case "param":
    case "literal":
    case "star":
      return true
    case "cast":
    case "collate":
    case "is_null":
    case "is_json":
    case "json_access":
    case "date_interval":
    case "aliased_expr":
      return isRepeatable(node.expr)
    case "unary_op":
      return isRepeatable(node.operand)
    case "binary_op":
      return isRepeatable(node.left) && isRepeatable(node.right)
    case "between":
      return isRepeatable(node.expr) && isRepeatable(node.low) && isRepeatable(node.high)
    case "in":
      return (
        isRepeatable(node.expr) && Array.isArray(node.values) && node.values.every(isRepeatable)
      )
    case "case":
      return (
        optional(node.operand) &&
        optional(node.else_) &&
        node.whens.every((w) => isRepeatable(w.condition) && isRepeatable(w.result))
      )
    case "tuple":
      return node.elements.every(isRepeatable)
    case "function_call":
      return (
        DETERMINISTIC_FUNCTIONS.has(node.name.toUpperCase()) &&
        node.args.every(isRepeatable) &&
        optional(node.filter)
      )
    default:
      return false
  }
}

/** Throws when an emulation has to write `node` more than once and its value may differ. @internal */
export function assertRepeatable(node: ExpressionNode, what: string): void {
  if (isRepeatable(node)) return
  const kind = node.type === "function_call" ? `${node.name}()` : node.type
  throw new InvalidExpressionError(
    `${what} is written more than once on this database, so it has to be a column, a value or a deterministic expression of them; got ${kind}. Compute it in a subquery or a CTE and use its column.`,
  )
}
