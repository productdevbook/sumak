import type { BinaryOpNode } from "../ast/nodes.ts"
import { UnsupportedDialectFeatureError } from "../errors.ts"

/** `LOWER(a) LIKE LOWER(b)` for the engines without ILIKE. @internal */
export function lowerBothSides(node: BinaryOpNode, dialect: string): BinaryOpNode {
  if (node.escape !== undefined && node.escape.toLowerCase() !== node.escape.toUpperCase()) {
    throw new UnsupportedDialectFeatureError(
      dialect,
      `a letter as the escape of a case-insensitive LIKE (the pattern is lower-cased, and ${JSON.stringify(node.escape)} with it; use a character without case)`,
    )
  }
  return {
    ...node,
    op: node.op === "NOT ILIKE" ? "NOT LIKE" : "LIKE",
    left: { type: "function_call", name: "LOWER", args: [node.left] },
    right: { type: "function_call", name: "LOWER", args: [node.right] },
  }
}
