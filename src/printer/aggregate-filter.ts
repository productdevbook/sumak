import type { ExpressionNode, FunctionCallNode } from "../ast/nodes.ts"
import { unsupportedForm } from "../dialect/features.ts"
import type { Engine } from "../dialect/version.ts"
import { InvalidExpressionError } from "../errors.ts"

/** Aggregates that skip NULL, so `f(CASE WHEN c THEN x END)` is `f(x) FILTER (WHERE c)`. */
const SKIPS_NULL: ReadonlySet<string> = new Set([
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
  "STRING_AGG",
  "GROUP_CONCAT",
])

/** The call without FILTER: the condition moves into the first argument. @internal */
export function withFilterAsCase(node: FunctionCallNode, dialect: Engine): FunctionCallNode {
  if (node.filter === undefined) return node
  const name = node.name.toUpperCase()
  if (!SKIPS_NULL.has(name)) {
    throw unsupportedForm(
      dialect,
      `FILTER (WHERE …) on ${node.name}() (it does not skip NULL, so CASE WHEN … END in its argument is not the same)`,
      ["pg", "sqlite"],
    )
  }
  const [first, ...rest] = node.args
  if (name === "COUNT" && rest.length > 0) {
    throw new InvalidExpressionError("COUNT with FILTER takes one argument.")
  }
  const counted: ExpressionNode =
    first === undefined || first.type === "star" ? { type: "literal", value: 1 } : first
  return {
    ...node,
    args: [{ type: "case", whens: [{ condition: node.filter, result: counted }] }, ...rest],
    filter: undefined,
  }
}
