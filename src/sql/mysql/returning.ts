import { levels, mainVerbAt } from "../outline.ts"
import type { Outline } from "../outline.ts"
import { renderSql } from "../parse.ts"
import type { ParsedFile } from "../parse.ts"

const MODIFIERS = new Set([
  "LOW_PRIORITY",
  "HIGH_PRIORITY",
  "DELAYED",
  "QUICK",
  "IGNORE",
  "INTO",
  "FROM",
])

/** What follows the table each verb writes. */
const AFTER_TABLE: Readonly<Record<string, ReadonlySet<string>>> = {
  INSERT: new Set(["(", "PARTITION", "VALUES", "VALUE", "SET", "SELECT", "WITH"]),
  UPDATE: new Set(["SET"]),
  DELETE: new Set(["WHERE", "ORDER", "LIMIT", "RETURNING"]),
}

/**
 * The `RETURNING` list of a write as a query of the table it writes. MariaDB says what a write
 * returns only when it runs, and what a query returns when it is prepared; the columns of the list
 * can only be those of the table.
 */
export function returnedAsSelect(file: ParsedFile, { items }: Outline): string | undefined {
  const entries = levels(file.tokens)
  const main = mainVerbAt(entries)
  const stops = AFTER_TABLE[entries[main]?.word ?? ""]
  if (stops === undefined || items.length === 0) return undefined
  const from = entries.findIndex(({ word }, i) => i > main && !MODIFIERS.has(word))
  const to = entries.findIndex(
    ({ word, token }, i) => i > from && stops.has(token.kind === "punct" ? token.value : word),
  )
  const print = (start: number, end: number): string =>
    renderSql({ ...file, tokens: file.tokens.slice(start, end) }, () => "?").sql
  const list = print(
    file.tokens.indexOf(items[0]!.tokens[0]!),
    file.tokens.indexOf(items.at(-1)!.last) + 1,
  )
  return `SELECT ${list}\nFROM ${print(from, to)}`
}
