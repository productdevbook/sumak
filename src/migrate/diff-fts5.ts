import type { CreateTriggerNode, CreateVirtualTableNode, DDLNode } from "../ast/ddl-nodes.ts"
import { tableRef } from "../ast/nodes.ts"
import { InvalidMigrationPlanError } from "../errors.ts"
import { searchColumns, syncTriggers } from "../schema/fts5-sync.ts"
import type { Fts5Options, NormalizedTable } from "../schema/table.ts"
import { canonicalJson } from "./schema-objects.ts"

type Tables = Readonly<Record<string, NormalizedTable>>
type SearchTable = NormalizedTable & { readonly fts5: Fts5Options }

/** Not the prefix of a table rebuild, whose checks a migration file runs on every copy of that name. */
const COPY_PREFIX = "__sumak_fts_"

export const isSearchTable = (table: NormalizedTable | undefined): table is SearchTable =>
  table?.fts5 !== undefined

export function createSearchTable(name: string, table: SearchTable): CreateVirtualTableNode {
  const { sync: _sync, ...options } = table.fts5
  return {
    type: "create_virtual_table",
    table: tableRef(name),
    columns: searchColumns(table),
    options,
  }
}

/** What the CREATE statement says; whether the triggers are there is seen in the triggers. */
function definitionOf(table: SearchTable): string {
  const { content, contentRowid, unindexed = [], tokenize, prefix = [], detail } = table.fts5
  return canonicalJson([
    searchColumns(table).map((column) => [column, unindexed.includes(column)]),
    content === undefined ? null : [content, contentRowid ?? "rowid"],
    (tokenize ?? "").trim().replaceAll(/\s+/g, " "),
    prefix,
    detail ?? "full",
    table.fts5.columnsize !== false,
  ])
}

interface SearchDiffInput {
  /** The tables of the database under their new names, everything else about them as it is. */
  readonly before: Tables
  readonly after: Tables
  /** `"table.column"` to the new name of the column. */
  readonly columnRenames: Readonly<Record<string, string>>
  /** Leave what the schema no longer has as it is. */
  readonly keepRemoved: boolean
  readonly createdTriggers: readonly CreateTriggerNode[]
  /** The steps of the other tables, which run first. */
  readonly planned: readonly DDLNode[]
}

/** The steps that create the FTS5 tables and make the changed ones anew: SQLite alters none of them. */
export function diffSearchTables(input: SearchDiffInput): DDLNode[] {
  const { before, after, planned } = input
  const rebuilt = new Set(
    planned.flatMap((n) =>
      n.type === "create_table" && n.rebuildOf !== undefined ? [n.rebuildOf] : [],
    ),
  )
  const created = new Set(input.createdTriggers.map((t) => t.name))
  return Object.entries(after).flatMap(([name, table]): DDLNode[] => {
    if (!isSearchTable(table)) return []
    const { content } = table.fts5
    const index: DDLNode[] =
      content !== undefined && Object.hasOwn(before, content)
        ? [{ type: "fill_virtual_table", table: tableRef(name) }]
        : []
    const was = Object.hasOwn(before, name) ? before[name] : undefined
    if (was === undefined) return [createSearchTable(name, table), ...index]
    if (isSearchTable(was) && definitionOf(was) !== definitionOf(table)) {
      if (content === undefined && was.fts5.content !== undefined) {
        throw new InvalidMigrationPlanError(
          `"${name}" is an index on "${was.fts5.content}" and holds no text to keep; create the table that holds its own under another name and copy the rows`,
        )
      }
      return content === undefined
        ? copied(name, was, table, input)
        : reindexed(name, was, table, index, input)
    }
    const stale =
      content !== undefined &&
      (rebuilt.has(content) || syncTriggers(name, table).some((t) => created.has(t.name)))
    return stale ? index : []
  })
}

function reindexed(
  name: string,
  was: SearchTable,
  table: SearchTable,
  index: readonly DDLNode[],
  { keepRemoved }: SearchDiffInput,
): DDLNode[] {
  const holdsText = was.fts5.content === undefined
  if (holdsText && keepRemoved) {
    throw new InvalidMigrationPlanError(
      `cannot make "${name}" an index on "${table.fts5.content}" and keep the text it holds; plan with { allowDestructive: true }`,
    )
  }
  return [
    { type: "drop_table", table: tableRef(name), ...(holdsText ? {} : { rebuild: true }) },
    { ...createSearchTable(name, table), recreated: true },
    ...index,
  ]
}

/** By way of a second table and not of a rename, which fails while a trigger or a view names the first. */
function copied(
  name: string,
  was: SearchTable,
  table: SearchTable,
  { columnRenames, keepRemoved }: SearchDiffInput,
): DDLNode[] {
  const old = searchColumns(was)
  const sources = new Map(
    old.map((column) => [columnRenames[`${name}.${column}`] ?? column, column]),
  )
  const wanted = searchColumns(table)
  const removed = [...sources].flatMap(([now, column]) => (wanted.includes(now) ? [] : [column]))
  const target: SearchTable =
    keepRemoved && removed.length > 0
      ? {
          ...table,
          columns: {
            ...table.columns,
            ...Object.fromEntries(removed.map((column) => [column, was.columns[column]!])),
          },
          fts5: {
            ...table.fts5,
            unindexed: [
              ...(table.fts5.unindexed ?? []),
              ...(was.fts5.unindexed ?? []).filter((column) => removed.includes(column)),
            ],
          },
        }
      : table
  if (definitionOf(target) === definitionOf(was)) return []
  const kept = searchColumns(target).filter((column) => sources.has(column))
  const left = keepRemoved ? [] : removed
  const [first, second] = [tableRef(name), tableRef(COPY_PREFIX + name)]
  return [
    { ...createSearchTable(second.name, target), recreated: true },
    {
      type: "fill_virtual_table",
      table: second,
      from: first,
      columns: kept.map((column) => {
        const source = sources.get(column)!
        return source === column ? { name: column } : { name: column, source }
      }),
      ...(left.length === 0 ? {} : { left }),
    },
    { type: "drop_table", table: first, rebuild: true },
    { ...createSearchTable(name, target), recreated: true },
    {
      type: "fill_virtual_table",
      table: first,
      from: second,
      columns: kept.map((column) => ({ name: column })),
    },
    { type: "drop_table", table: second, rebuild: true },
  ]
}
