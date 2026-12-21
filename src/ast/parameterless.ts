import { InvalidExpressionError } from "../errors.ts"
import type { ExpressionNode } from "./nodes.ts"
import { ASTWalker } from "./walker.ts"

class ParameterFinder extends ASTWalker {
  found = false

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    if (expr.type === "param" || (expr.type === "raw" && expr.params.length > 0)) {
      this.found = true
      return expr
    }
    return super.visitExpression(expr)
  }
}

/** Whether an expression binds a value. */
export function hasParameter(expr: ExpressionNode): boolean {
  const finder = new ParameterFinder()
  finder.visitExpression(expr)
  return finder.found
}

/**
 * Refuses a bound value in the predicate of a conflict target. The planner matches the predicate
 * with the one of the index, which it cannot do for a value it does not know.
 */
export function assertConstantTarget(predicate: ExpressionNode): void {
  if (hasParameter(predicate)) {
    throw new InvalidExpressionError(
      "The where of an ON CONFLICT target takes no parameters: a bound value matches no partial index. Write constants with sql.lit().",
    )
  }
}
