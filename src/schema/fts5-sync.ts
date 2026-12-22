import type { CreateTriggerNode } from "../ast/ddl-nodes.ts"
import { quoteIdentifier } from "../utils/identifier.ts"
import { triggerKey } from "./object-keys.ts"
import { splitTableKey } from "./table-key.ts"
import type { Fts5Options, NormalizedTable } from "./table.ts"

const quoted = (name: string): string => quoteIdentifier(name, "sqlite")

/** The columns of an FTS5 table that its CREATE statement lists. */
export const searchColumns = ({ columns }: { readonly columns: object }): string[] =>
  Object.keys(columns).filter((column) => column !== "rowid")

const SYNC = [
  ["_ai", "INSERT"],
  ["_ad", "DELETE"],
  ["_au", "UPDATE"],
] as const

export const syncTriggerNames = (name: string): string[] => SYNC.map(([suffix]) => name + suffix)

/** The triggers that keep an FTS5 table in step with the table it indexes, as SQLite documents them. */
export function syncTriggers(
  name: string,
  table: { readonly columns: object; readonly fts5?: Fts5Options },
): CreateTriggerNode[] {
  const { content, contentRowid = "rowid", sync } = table.fts5 ?? {}
  if (content === undefined || sync === false) return []
  const names = searchColumns(table)
  const into = (first: readonly string[]): string =>
    `INSERT INTO ${quoted(name)} (${[...first, "rowid", ...names].map(quoted).join(", ")}) VALUES `
  const row = (from: "NEW" | "OLD"): string =>
    [contentRowid, ...names].map((column) => `${from}.${quoted(column)}`).join(", ")
  const add = `${into([])}(${row("NEW")})`
  const remove = `${into([name])}('delete', ${row("OLD")})`
  const statements = { INSERT: [add], DELETE: [remove], UPDATE: [remove, add] }
  const on = splitTableKey(content)
  return SYNC.map(([suffix, event]) => ({
    type: "create_trigger",
    name: name + suffix,
    table: on.name,
    ...(on.schema === undefined ? {} : { schema: on.schema }),
    timing: "AFTER",
    events: [event],
    forEach: "ROW",
    functionName: "",
    body: { sqlite: statements[event].map((sql) => ({ type: "raw", sql, params: [] })) },
  }))
}

/** The sync triggers of all FTS5 tables, except one the schema declares itself. */
export function missingSyncTriggers(
  tables: Readonly<Record<string, NormalizedTable>>,
  declared: readonly CreateTriggerNode[],
): CreateTriggerNode[] {
  const taken = new Set(declared.map(triggerKey))
  return Object.entries(tables)
    .flatMap(([name, table]) => syncTriggers(name, table))
    .filter((trigger) => !taken.has(triggerKey(trigger)))
}
