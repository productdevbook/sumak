import type { CreateTriggerNode, CreateViewNode } from "../ast/ddl-nodes.ts"
import { ColumnBuilder } from "../schema/column.ts"
import type { ColumnDef } from "../schema/column.ts"
import { normalizeKeyDef, normalizeUniqueDef } from "../schema/table.ts"
import type { NormalizedTable, TableConstraints } from "../schema/table.ts"
import type { SQLDialect } from "../types.ts"
import type { SchemaLike } from "./diff.ts"
import { raw } from "./live-shared.ts"
import type { Outcome } from "./live-shared.ts"
import { ignoreExcludedReferences, mergeTable, removedTable } from "./live-tables.ts"
import type { Entry, LiveConstraint, LiveTable } from "./live-tables.ts"

export const COMMENT_WARNING =
  "table and column comments are applied when a table is created and are not compared with the live database"

export function normalizeAction(action: string | undefined): string {
  const a = (action ?? "NO ACTION").toUpperCase().replaceAll("_", " ")
  return a === "RESTRICT" ? "NO ACTION" : a
}

export function foreignKeyDef(
  columns: readonly string[],
  refTable: string,
  refColumns: readonly string[],
  onDelete: string | undefined,
  onUpdate: string | undefined,
): string {
  return `FOREIGN KEY (${columns.join(",")}) REFERENCES ${refTable} (${refColumns.join(",")}) ON DELETE ${normalizeAction(onDelete)} ON UPDATE ${normalizeAction(onUpdate)}`
}

export function viewNode(name: string, definition: string, base?: CreateViewNode): CreateViewNode {
  const node: CreateViewNode = { ...(base ?? { type: "create_view", name }) }
  delete node.asSelect
  node.asRaw = raw(definition)
  return node
}

export function brandedSchema(
  tables: Record<string, NormalizedTable>,
  views: Record<string, CreateViewNode>,
  triggers: readonly CreateTriggerNode[] = [],
): SchemaLike {
  return {
    __brand: "sumak.schema",
    tables,
    objects: { enums: {}, views, functions: [], triggers, rls: {}, policies: [] },
  } as unknown as SchemaLike
}

export function composeTables(
  desired: Record<string, NormalizedTable>,
  entriesByTable: ReadonlyMap<string, Entry[]>,
  live: ReadonlyMap<string, LiveTable>,
  scratch: ReadonlyMap<string, LiveTable>,
  out: Outcome,
  dialect?: SQLDialect,
  excluded: (table: string) => boolean = () => false,
): Record<string, NormalizedTable> {
  const tables: Record<string, NormalizedTable> = {}
  for (const [name, l] of live) {
    const user = desired[name]
    tables[name] = user
      ? mergeTable(
          name,
          user,
          entriesByTable.get(name) ?? [],
          ignoreExcludedReferences(
            name,
            l,
            scratch.get(name),
            entriesByTable.get(name) ?? [],
            excluded,
            out,
          ),
          scratch.get(name),
          out,
          dialect,
        )
      : removedTable(name, l, out, dialect)
  }
  const hasComments = Object.values(desired).some(
    (t) =>
      t.comment !== undefined || Object.values(t.columns).some((c) => c._def.comment !== undefined),
  )
  if (hasComments) out.warnings.push(COMMENT_WARNING)
  return tables
}

export function renameConstraints(
  c: TableConstraints,
  rename: (name: string) => string,
  refTable: (table: string) => string = (t) => t,
): TableConstraints {
  const out: Record<string, unknown> = { ...c }
  const named = <T extends { name?: string }>(d: T): T =>
    d.name === undefined ? d : { ...d, name: rename(d.name) }
  if (c.primaryKey !== undefined) out.primaryKey = named(normalizeKeyDef(c.primaryKey))
  if (c.uniques) out.uniques = c.uniques.map((u) => named(normalizeUniqueDef(u)))
  if (c.checks) out.checks = c.checks.map(named)
  if (c.foreignKeys) {
    out.foreignKeys = c.foreignKeys.map((f) => ({
      ...named(f),
      references: { ...f.references, table: refTable(f.references.table) },
    }))
  }
  return out as unknown as TableConstraints
}

export function renameReferences(
  columns: NormalizedTable["columns"],
  refTable: (table: string) => string,
): NormalizedTable["columns"] {
  return Object.fromEntries(
    Object.entries(columns).map(([name, b]) => {
      const ref = b._def.references
      return [
        name,
        ref
          ? new ColumnBuilder(b._def.dataType, {
              ...b._def,
              references: { ...ref, table: refTable(ref.table) },
            })
          : b,
      ]
    }),
  )
}

/** MySQL and SQL Server take a constraint name once per schema, and the live table has this one. */
export function withoutCheckNames(columns: NormalizedTable["columns"]): NormalizedTable["columns"] {
  return Object.fromEntries(
    Object.entries(columns).map(([name, b]) => {
      if (b._def.check?.name === undefined) return [name, b]
      const { name: _name, ...check } = b._def.check
      return [name, new ColumnBuilder(b._def.dataType, { ...b._def, check })]
    }),
  )
}

export function withoutForeignKeys(
  table: NormalizedTable,
  constraints: TableConstraints | undefined,
): NormalizedTable {
  const columns = Object.fromEntries(
    Object.entries(table.columns).map(([name, b]) => {
      if (!b._def.references) return [name, b]
      const def = Object.fromEntries(Object.entries(b._def).filter(([key]) => key !== "references"))
      return [name, new ColumnBuilder(b._def.dataType, def as Partial<ColumnDef>)]
    }),
  )
  const kept = constraints
    ? Object.fromEntries(Object.entries(constraints).filter(([key]) => key !== "foreignKeys"))
    : undefined
  return {
    ...table,
    columns,
    ...(kept ? { constraints: kept as unknown as TableConstraints } : {}),
  }
}

export function declaredForeignKeys(table: NormalizedTable, entries: Entry[]): LiveConstraint[] {
  const out: LiveConstraint[] = []
  for (const e of entries) {
    if (e.kind !== "f") continue
    const f = e.def as {
      columns: readonly string[]
      references: { table: string; columns: readonly string[] }
      onDelete?: string
      onUpdate?: string
    }
    out.push({
      name: e.name,
      kind: "f",
      def: foreignKeyDef(
        f.columns,
        f.references.table,
        f.references.columns,
        f.onDelete,
        f.onUpdate,
      ),
      columns: [...f.columns],
      refTable: f.references.table,
      refColumns: [...f.references.columns],
    })
  }
  for (const [column, b] of Object.entries(table.columns)) {
    const ref = b._def.references
    if (!ref) continue
    out.push({
      name: `__sumak_column_${column}`,
      kind: "f",
      def: foreignKeyDef([column], ref.table, [ref.column], ref.onDelete, ref.onUpdate),
      columns: [column],
      refTable: ref.table,
      refColumns: [ref.column],
    })
  }
  return out
}

/** A live view the database rewrites, so it cannot be compared: kept with a warning, or rebuilt. */
export function uncomparedView(
  user: CreateViewNode,
  definition: string,
  recreate: boolean,
  out: Outcome,
): CreateViewNode {
  if (recreate) return { ...user, asRaw: raw(` ${definition}`) }
  const kind = user.materialized ? "materialized view" : "view"
  out.warnings.push(`${kind} "${user.name}" not compared; pass --recreate-views to recreate it`)
  return { ...user }
}
