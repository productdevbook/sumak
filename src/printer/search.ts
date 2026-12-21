import type { ExpressionNode, FullTextSearchNode } from "../ast/nodes.ts"
import { InvalidExpressionError } from "../errors.ts"

/** The text search a rank or a highlight reads. @internal */
export function searchOf(node: ExpressionNode | undefined): FullTextSearchNode {
  if (node?.type === "full_text_search") return node
  throw new InvalidExpressionError(
    `textRank() and highlight() take the result of textSearch(), got ${node === undefined ? "nothing" : `a ${node.type}`}.`,
  )
}
