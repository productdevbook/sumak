import type { BinaryOpNode } from "../ast/nodes.ts"
import { unsupportedForm } from "../dialect/features.ts"
import type { Engine } from "../dialect/version.ts"

/** `LOWER(a) LIKE LOWER(b)` for the engines without ILIKE. @internal */
export function lowerBothSides(node: BinaryOpNode, dialect: Engine): BinaryOpNode {
  if (node.escape !== undefined && node.escape.toLowerCase() !== node.escape.toUpperCase()) {
    throw unsupportedForm(
      dialect,
      `a letter as the escape of a case-insensitive LIKE (the pattern is lower-cased, and ${JSON.stringify(node.escape)} with it; use a character without case)`,
      ["pg"],
    )
  }
  return {
    ...node,
    op: node.op === "NOT ILIKE" ? "NOT LIKE" : "LIKE",
    left: { type: "function_call", name: "LOWER", args: [node.left] },
    right: { type: "function_call", name: "LOWER", args: [node.right] },
  }
}
