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
  return fitted(`${table}_${column}_${SUFFIX[kind]}`)
}

/** The name a primary key without one gets when SQL Server has to create it again. */
export function primaryKeyName(table: string): string {
  return fitted(`${table}_pkey`)
}

/** The name a table-level CHECK or FOREIGN KEY without one gets when it is validated by name. */
export function tableConstraintName(
  table: string,
  columns: readonly string[],
  kind: Exclude<ColumnConstraintKind, "unique">,
  taken: ReadonlySet<string>,
): string {
  const base = [table, ...columns, SUFFIX[kind]].join("_")
  let name = fitted(base)
  for (let i = 1; taken.has(name); i++) name = fitted(`${base}${i}`)
  return name
}

/** The CHECK that proves a column has no NULL before SET NOT NULL, so the table is not scanned. */
export function notNullCheckName(table: string, column: string): string {
  return fitted(`${table}_${column}_not_null`)
}

/** The name the old type has while an enum is rebuilt. */
export function oldEnumName(name: string): string {
  return fitted(`${name}__sumak_old`)
}

function fitted(name: string): string {
  if (name.length * 3 <= MAX_LENGTH || utf8Length(name) <= MAX_LENGTH) return name
  return `${utf8Prefix(name, MAX_LENGTH - 9)}_${hash(name)}`
}
