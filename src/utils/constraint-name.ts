import { utf8Length, utf8Prefix } from "./utf8.ts"

export type ColumnConstraintKind = "unique" | "check" | "foreign_key"

const SUFFIX: Record<ColumnConstraintKind, string> = {
  unique: "key",
  check: "check",
  foreign_key: "fkey",
}

const MAX_LENGTH = 63

function hash(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, "0")
}

/**
 * The name given to a column-level UNIQUE, CHECK or REFERENCES. PostgreSQL derives the same name
 * for the inline form, so a constraint created inline and one added later are the same object.
 */
export function columnConstraintName(
  table: string,
  column: string,
  kind: ColumnConstraintKind,
): string {
  const name = `${table}_${column}_${SUFFIX[kind]}`
  if (name.length * 3 <= MAX_LENGTH || utf8Length(name) <= MAX_LENGTH) return name
  return `${utf8Prefix(name, MAX_LENGTH - 9)}_${hash(name)}`
}
