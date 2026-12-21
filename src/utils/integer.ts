import type { FrameSpec } from "../ast/nodes.ts"
import { InvalidArgumentError } from "../errors.ts"

export function nonNegativeInteger(value: unknown, method: string): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value
  const shown = typeof value === "string" ? JSON.stringify(value) : String(value)
  throw new InvalidArgumentError(`${method} needs a non-negative integer, got ${shown}`)
}

export function isInt32(value: unknown): value is number {
  return (
    Number.isInteger(value) && (value as number) >= -2147483648 && (value as number) <= 2147483647
  )
}

export function checkFrame(frame: FrameSpec | undefined): void {
  if (frame === undefined) return
  for (const bound of [frame.start, frame.end]) {
    if (bound !== undefined && (bound.type === "preceding" || bound.type === "following")) {
      nonNegativeInteger(bound.value, `a window frame ${bound.type.toUpperCase()} offset`)
    }
  }
}
