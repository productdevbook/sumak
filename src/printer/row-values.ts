import type { ExpressionNode } from "../ast/nodes.ts"
import { InvalidExpressionError, UnsupportedDialectFeatureError } from "../errors.ts"

export type RowPair = readonly [left: ExpressionNode, right: ExpressionNode]

function elementsOf(side: ExpressionNode): readonly ExpressionNode[] {
  if (side.type !== "tuple") {
    throw new UnsupportedDialectFeatureError(
      "mssql",
      `a tuple compared with ${side.type === "subquery" || side.type === "quantified" ? "a subquery" : "a value that is not a tuple"} (it is printed element by element; use EXISTS with a correlated condition)`,
    )
  }
  return side.elements
}

/** The elements of two tuples, side by side. @internal */
export function rowPairs(left: ExpressionNode, right: ExpressionNode): RowPair[] {
  const lefts = elementsOf(left)
  const rights = elementsOf(right)
  if (lefts.length !== rights.length) {
    throw new InvalidExpressionError(
      `A tuple of ${lefts.length} is compared with a tuple of ${rights.length}: both sides need the same number of elements.`,
    )
  }
  return lefts.map((element, i) => [element, rights[i]!])
}
