import { Bound } from "../utils/bind.ts"
import type { ExpressionNode } from "./nodes.ts"

/** Whether two expressions are the same text with the same values. A column may leave its table out. */
export function sameExpression(a: ExpressionNode, b: ExpressionNode): boolean {
  if (a.type === "column_ref" && b.type === "column_ref") {
    const sameTable = a.table === undefined || b.table === undefined || a.table === b.table
    return a.column === b.column && sameTable
  }
  return sameValue(a, b)
}

/** A plain object, or a class whose own fields hold all of it; another may keep its value private. */
function isOpen(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value)
  return (
    proto === null ||
    Object.getPrototypeOf(proto) === null ||
    Array.isArray(value) ||
    value instanceof Uint8Array ||
    value instanceof Bound
  )
}

export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime()
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b) || !isOpen(a)) return false
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const names = new Set([...Object.keys(left), ...Object.keys(right)])
  if (left["type"] === "column_ref" && right["type"] === "column_ref") {
    return sameExpression(a as ExpressionNode, b as ExpressionNode)
  }
  return [...names].every((name) => sameValue(left[name], right[name]))
}
