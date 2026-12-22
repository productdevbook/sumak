/** `value` as PostgreSQL reads it when the type of the parameter is left open; null stays null. */
export function pgText(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === "string") return value
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Uint8Array) return pgBytes(value)
  if (Array.isArray(value)) return pgArray(value)
  return typeof value === "object" ? JSON.stringify(value) : String(value as number)
}

/** The hex form of a `bytea`. */
export function pgBytes(bytes: Uint8Array): string {
  let text = "\\x"
  for (const byte of bytes) text += byte.toString(16).padStart(2, "0")
  return text
}

function pgArray(list: readonly unknown[]): string {
  const parts = list.map((item) => {
    if (Array.isArray(item)) return pgArray(item)
    const text = pgText(item)
    return text === null ? "NULL" : `"${text.replace(/[\\"]/g, "\\$&")}"`
  })
  return `{${parts.join(",")}}`
}
