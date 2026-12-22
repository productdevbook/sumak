import type { ExpressionNode, InsertNode, ParamNode } from "../ast/nodes.ts"
import type { Printer } from "./types.ts"

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"))

/** The text PostgreSQL reads `value` from; `undefined` is NULL. */
function textOf(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value === "string") return value
  if (typeof value === "boolean") return value ? "t" : "f"
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Uint8Array) {
    let hex = "\\x"
    for (const byte of value) hex += HEX[byte]
    return hex
  }
  if (Array.isArray(value)) return `{${value.map(elementOf).join(",")}}`
  return String(value)
}

function elementOf(value: unknown): string {
  if (Array.isArray(value)) return textOf(value)!
  const text = textOf(value)
  return text === undefined ? "NULL" : `"${text.replace(/["\\]/g, "\\$&")}"`
}

const ESCAPES: Readonly<Record<string, string>> = {
  "\\": "\\\\",
  "\t": "\\t",
  "\n": "\\n",
  "\r": "\\r",
}

/** One value of a COPY line. */
export function copyField(value: unknown): string {
  const text = textOf(value)
  return text === undefined ? "\\N" : text.replace(/[\\\t\n\r]/g, (c) => ESCAPES[c]!)
}

/** Whether `node` is a value rather than SQL. */
export function isValue(node: ExpressionNode): boolean {
  return node.type === "param" || node.type === "literal"
}

/** The rows of `node`, whose cells are all values, as COPY lines. */
export function printCopyRows(node: InsertNode, printer: Printer): string {
  let out = ""
  for (const row of node.values) {
    const fields = row.map((cell, i) => {
      if (cell.type === "literal") return copyField(cell.value)
      const { value, codec, column } = cell as ParamNode
      return copyField(printer.coerceParam(value, i + 1, codec, column))
    })
    out += `${fields.join("\t")}\n`
  }
  return out
}
