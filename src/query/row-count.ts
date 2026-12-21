import type { ExpressionNode } from "../ast/nodes.ts"
import { isPlaceholder } from "../builder/compiled.ts"
import type { PlaceholderMarker } from "../builder/compiled.ts"
import { nonNegativeInteger } from "../utils/integer.ts"

/** The number a `limit()` or `offset()` keeps, or the placeholder a compiled query fills in. */
export function rowCountNode(value: number | PlaceholderMarker, method: string): ExpressionNode {
  return Object.freeze(
    isPlaceholder(value)
      ? { type: "param", index: 0, value }
      : { type: "literal", value: nonNegativeInteger(value, method) },
  )
}
