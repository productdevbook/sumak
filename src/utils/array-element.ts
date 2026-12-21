import { Bound } from "./bind.ts"
import { isInt32 } from "./integer.ts"

export interface ArrayElement {
  /** The PostgreSQL element type the values fit. */
  readonly pgType: string
  readonly kind: "number" | "bigint" | "other"
}

/** What the elements of a bound array are; `undefined` when they have no one type. */
export function arrayElementOf(value: unknown): ArrayElement | undefined {
  if (!(value instanceof Bound) || value.kind !== "array" || !Array.isArray(value.value)) {
    return undefined
  }
  const items = value.value.flat(Infinity).filter((v) => v !== null) as unknown[]
  if (items.every((v) => typeof v === "string")) return { pgType: "text", kind: "other" }
  if (items.every((v) => typeof v === "boolean")) return { pgType: "boolean", kind: "other" }
  if (items.every((v) => v instanceof Date)) return { pgType: "timestamptz", kind: "other" }
  if (items.every((v) => typeof v === "bigint")) return { pgType: "int8", kind: "bigint" }
  if (items.every(isInt32)) return { pgType: "int4", kind: "number" }
  if (items.every((v) => Number.isSafeInteger(v))) return { pgType: "int8", kind: "number" }
  if (items.every((v) => typeof v === "number")) return { pgType: "float8", kind: "number" }
  return undefined
}
