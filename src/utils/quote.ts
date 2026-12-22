const MAX_INPUT = 80
const MAX_SQL = 200

/**
 * A string that reached sumak at run time, as a message echoes it: quoted, escaped and cut at 80
 * characters, so it can neither forge a line of a log nor fill one.
 *
 * @internal
 */
export function quote(value: string): string {
  const cut = value.length > MAX_INPUT
  const text = JSON.stringify(cut ? value.slice(0, MAX_INPUT) : value).replaceAll(
    /[\u007F-\u009F\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  )
  return cut ? `${text.slice(0, -1)}…"` : text
}

/** {@link quote} for a value of any type: only a string is quoted, and an object is named by kind. @internal */
export function echo(value: unknown): string {
  if (typeof value === "string") return quote(value)
  if (Array.isArray(value)) return "an array"
  if (typeof value === "function") return "a function"
  return typeof value === "object" && value !== null ? "an object" : String(value)
}

/** The text of a statement in a message, cut at 200 characters. @internal */
export function cutSql(sql: string): string {
  return sql.length > MAX_SQL ? `${sql.slice(0, MAX_SQL)}…` : sql
}
