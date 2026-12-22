import type { AlterTableNode, CreatePolicyNode, CreateTriggerNode } from "../ast/ddl-nodes.ts"
import type { TableRefNode } from "../ast/nodes.ts"
import { InvalidMigrationPlanError } from "../errors.ts"
import { ColumnBuilder } from "../schema/column.ts"
import { mapPartitionBy } from "../schema/partitions.ts"
import type { GrantDef } from "../schema/role.ts"
import { joinTableKey, splitTableKey } from "../schema/table-key.ts"
import type {
  ExcludeDef,
  ForeignKeyDef,
  IndexColumn,
  IndexDef,
  NormalizedTable,
  PrimaryKeyDef,
  TableConstraints,
  UniqueDef,
} from "../schema/table.ts"
import type { SQLDialect } from "../types.ts"
import { isMarkedLive, markLive } from "./constraints.ts"
import { MigrationRenameError, normalizeSchema, sameType, splitSchema, tableRefOf } from "./diff.ts"
import type { DiffOptions, SchemaLike } from "./diff.ts"
import { isInvalidIndex, markInvalidIndex } from "./online.ts"
import type { RlsMap } from "./schema-policies.ts"
import type { SchemaSnapshot } from "./snapshot.ts"

type Renames = NonNullable<DiffOptions["renames"]>
type Tables = Readonly<Record<string, NormalizedTable>>
/** The tables of one side with the names of their columns. */
type Shape = Readonly<Record<string, ReadonlySet<string>>>

/** One direction of a renaming; both take the names that hold before it. */
export interface Names {
  readonly table: (key: string) => string
  readonly column: (table: string, column: string) => string
}

/** Every name stays. */
export const SAME_NAMES: Names = { table: (key) => key, column: (_, column) => column }

/** The entries of `renames` that change something between two schemas. */
export interface Renaming {
  readonly empty: boolean
  readonly entries: {
    readonly tables: Record<string, string>
    readonly columns: Record<string, string>
  }
  /** By the new key of the table: the new column names and the old ones. */
  readonly columns: ReadonlyMap<string, ReadonlyMap<string, string>>
  readonly forward: Names
  readonly backward: Names
  readonly tableNodes: readonly AlterTableNode[]
  readonly columnNodes: readonly AlterTableNode[]
}

export const shapeOfTables = (tables: Tables): Shape =>
  Object.fromEntries(Object.entries(tables).map(([k, t]) => [k, new Set(Object.keys(t.columns))]))

/** What was read from a database, by table. */
type Found = ReadonlyMap<string, { readonly columns: readonly { readonly name: string }[] }>

export const shapeOfLive = (tables: Found, excluded: (key: string) => boolean): Shape =>
  Object.fromEntries(
    [...tables]
      .filter(([key]) => !excluded(key))
      .map(([key, t]) => [key, new Set(t.columns.map((c) => c.name))]),
  )

/** Leaves out what is applied already, and what neither side has; the diff reports the latter. */
export function renamingOf(renames: Renames | undefined, before: Shape, after: Shape): Renaming {
  const tables = new Map<string, string>()
  const tableNodes: AlterTableNode[] = []
  const has = (side: Shape, key: string): boolean => Object.hasOwn(side, key)
  for (const [from, to] of Object.entries(renames?.tables ?? {})) {
    if (!has(before, from) || has(before, to) || !has(after, to) || has(after, from)) continue
    const target = splitTableKey(to)
    if (splitTableKey(from).schema !== target.schema) {
      throw new InvalidMigrationPlanError(
        `cannot rename table "${from}" to "${to}": a table does not move to another namespace; create the new table, copy the rows and drop the old one`,
      )
    }
    if ([...tables.values()].includes(to)) {
      throw new MigrationRenameError(from, `"${to}" is the new name of another table`, "tables")
    }
    tables.set(from, to)
    tableNodes.push({
      type: "alter_table",
      table: tableRefOf(from),
      actions: [{ kind: "rename_table", to: target.name }],
    })
  }
  const oldKeys = new Map([...tables].map(([from, to]) => [to, from]))

  const columns = new Map<string, Map<string, string>>()
  const entries: Record<string, string> = {}
  const columnNodes: AlterTableNode[] = []
  for (const [key, wanted] of Object.entries(after)) {
    const was = before[oldKeys.get(key) ?? key]
    if (was === undefined) continue
    for (const [entry, to] of Object.entries(renames?.columns ?? {})) {
      if (!entry.startsWith(`${key}.`)) continue
      const from = entry.slice(key.length + 1)
      if (!was.has(from) || was.has(to) || !wanted.has(to) || wanted.has(from)) continue
      const own = columns.get(key) ?? new Map<string, string>()
      if (own.has(to)) {
        throw new MigrationRenameError(entry, `"${to}" is the new name of another column`)
      }
      columns.set(key, own.set(to, from))
      entries[entry] = to
      columnNodes.push({
        type: "alter_table",
        table: tableRefOf(key),
        actions: [{ kind: "rename_column", from, to }],
      })
    }
  }

  const forward: Names = {
    table: (key) => tables.get(key) ?? key,
    column: (key, column) => {
      for (const [to, from] of columns.get(forward.table(key)) ?? []) if (from === column) return to
      return column
    },
  }
  return {
    empty: tables.size === 0 && columns.size === 0,
    entries: { tables: Object.fromEntries(tables), columns: entries },
    columns,
    forward,
    backward: {
      table: (key) => oldKeys.get(key) ?? key,
      column: (key, column) => columns.get(key)?.get(column) ?? column,
    },
    tableNodes,
    columnNodes,
  }
}

/**
 * The renames the other way round on scratch tables, which `place` finds by the key they have in the
 * schema. The database then writes the definitions of the schema under the names a live table has,
 * and nobody has to rename that one, or to parse SQL, to compare the two.
 */
export function undoRenames(
  { columns, entries }: Renaming,
  place: (key: string) => TableRefNode,
): AlterTableNode[] {
  return [
    ...[...columns].flatMap(([key, names]) =>
      [...names].map(([to, from]): AlterTableNode => ({
        type: "alter_table",
        table: place(key),
        actions: [{ kind: "rename_column", from: to, to: from }],
      })),
    ),
    ...Object.entries(entries.tables).map(([from, to]): AlterTableNode => ({
      type: "alter_table",
      table: place(to),
      actions: [{ kind: "rename_table", to: place(from).name }],
    })),
  ]
}

/** The column names an expression over one table reads. */
export function mapRefs<T>(value: T, key: string, names: Names): T {
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) {
    const next = value.map((v) => mapRefs(v, key, names))
    return next.some((v, i) => v !== value[i]) ? (next as T) : value
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) return value
  const node = value as Record<string, unknown>
  if (node.type === "column_ref" && typeof node.column === "string") {
    if (node.table !== undefined && node.table !== key) return value
    const column = names.column(key, node.column)
    const table = node.table === undefined ? undefined : names.table(key)
    if (column === node.column && table === node.table) return value
    return { ...node, column, ...(table === undefined ? {} : { table }) } as T
  }
  let changed = false
  const next = Object.fromEntries(
    Object.entries(node).map(([k, v]) => {
      const mapped = mapRefs(v, key, names)
      changed ||= mapped !== v
      return [k, mapped]
    }),
  )
  return changed ? (next as T) : value
}

function mapExpression<E>(expression: E, key: string, names: Names): E {
  if (expression === null || typeof expression !== "object") return expression
  const { node } = expression as { node?: unknown }
  const next = mapRefs(node, key, names)
  return next === node ? expression : ({ node: next } as unknown as E)
}

function mapColumn(
  builder: ColumnBuilder<any, any, any>,
  key: string,
  names: Names,
): ColumnBuilder<any, any, any> {
  const { references: ref, check } = builder._def
  const checkNode = mapRefs(check?.node, key, names)
  const table = ref === undefined ? undefined : names.table(ref.table)
  const column = ref === undefined ? undefined : names.column(ref.table, ref.column)
  if (table === ref?.table && column === ref?.column && checkNode === check?.node) return builder
  return new ColumnBuilder(builder._def.dataType, {
    ...builder._def,
    ...(ref === undefined ? {} : { references: { ...ref, table: table!, column: column! } }),
    ...(checkNode === undefined ? {} : { check: { ...check!, node: checkNode } }),
  })
}

const carryLive = <T extends object>(from: T, to: T): T => (isMarkedLive(from) ? markLive(to) : to)

function mapKey<K extends PrimaryKeyDef | UniqueDef>(def: K, own: (c: string) => string): K {
  if (Array.isArray(def))
    return carryLive<K>(def, (def as readonly string[]).map(own) as unknown as K)
  const { columns } = def as { readonly columns: readonly string[] }
  return carryLive<K>(def, { ...def, columns: columns.map(own) })
}

function mapConstraints(c: TableConstraints, key: string, names: Names): TableConstraints {
  const own = (column: string): string => names.column(key, column)
  return {
    ...c,
    ...(c.primaryKey === undefined ? {} : { primaryKey: mapKey(c.primaryKey, own) }),
    ...(c.uniques === undefined ? {} : { uniques: c.uniques.map((u) => mapKey(u, own)) }),
    ...(c.checks === undefined
      ? {}
      : {
          checks: c.checks.map((check) =>
            carryLive(check, {
              ...check,
              expression: mapExpression(check.expression, key, names),
            }),
          ),
        }),
    ...(c.foreignKeys === undefined
      ? {}
      : {
          foreignKeys: c.foreignKeys.map((f): ForeignKeyDef =>
            carryLive(f, {
              ...f,
              columns: f.columns.map(own),
              references: {
                ...f.references,
                table: names.table(f.references.table),
                columns: f.references.columns.map((r) => names.column(f.references.table, r)),
              },
            }),
          ),
        }),
    ...(c.excludes === undefined
      ? {}
      : {
          excludes: c.excludes.map((e): ExcludeDef =>
            carryLive(e, {
              ...e,
              elements: e.elements.map((el) => ({
                ...el,
                expr:
                  typeof el.expr === "string" ? own(el.expr) : mapExpression(el.expr, key, names),
              })),
              ...(e.where === undefined ? {} : { where: mapExpression(e.where, key, names) }),
            }),
          ),
        }),
  }
}

function mapIndex(index: IndexDef, key: string, names: Names): IndexDef {
  const own = (column: string): string => names.column(key, column)
  const next = carryLive(index, {
    ...index,
    columns: index.columns.map((c): IndexColumn =>
      typeof c === "string"
        ? own(c)
        : {
            ...c,
            ...(c.column === undefined ? {} : { column: own(c.column) }),
            ...(c.expression === undefined
              ? {}
              : { expression: mapExpression(c.expression, key, names) }),
          },
    ),
    ...(index.include === undefined ? {} : { include: index.include.map(own) }),
    ...(index.where === undefined ? {} : { where: mapExpression(index.where, key, names) }),
  })
  return isInvalidIndex(index) ? markInvalidIndex(next) : next
}

/** The keys, indexes and references of a table under other names; its columns keep theirs. */
export function renameDefinitions(
  key: string,
  table: NormalizedTable,
  names: Names,
): NormalizedTable {
  return {
    ...table,
    columns: Object.fromEntries(
      Object.entries(table.columns).map(([c, b]) => [c, mapColumn(b, key, names)]),
    ),
    ...(table.constraints === undefined
      ? {}
      : { constraints: mapConstraints(table.constraints, key, names) }),
    ...(table.indexes === undefined
      ? {}
      : { indexes: table.indexes.map((i) => mapIndex(i, key, names)) }),
    ...(table.partitionBy === undefined
      ? {}
      : { partitionBy: mapPartitionBy(table.partitionBy, (c) => names.column(key, c)) }),
  }
}

/**
 * Tables that were read after the rename, under the names the database has without it. The column
 * maps stay the same objects: what the readers note about a table hangs on them.
 */
export function restoreNames(
  tables: Record<string, NormalizedTable>,
  { empty, backward }: Renaming,
): Record<string, NormalizedTable> {
  if (empty) return tables
  return Object.fromEntries(
    Object.entries(tables).map(([key, table]) => {
      const renamed = renameDefinitions(key, table, backward)
      const columns = table.columns as Record<string, ColumnBuilder<any, any, any>>
      for (const column of Object.keys(columns)) delete columns[column]
      for (const [column, builder] of Object.entries(renamed.columns)) {
        columns[backward.column(key, column)] = builder
      }
      return [backward.table(key), { ...renamed, columns }]
    }),
  )
}

interface TableObjects {
  readonly grants: readonly GrantDef[]
  readonly triggers: readonly CreateTriggerNode[]
  readonly policies: readonly CreatePolicyNode[]
  readonly rls: RlsMap
}

/** The objects that name a table they belong to. */
export function renameObjects<T extends TableObjects>(objects: T, names: Names): T {
  const onTable = <O extends { readonly schema?: string; readonly table: string }>(node: O): O => {
    const key = joinTableKey(node.schema, node.table)
    return { ...mapRefs(node, key, names), table: splitTableKey(names.table(key)).name }
  }
  return {
    ...objects,
    grants: objects.grants.map((g) => ({ ...g, table: names.table(g.table) })),
    triggers: objects.triggers.map((t) => {
      const key = joinTableKey(t.schema, t.table)
      const next = onTable(t)
      return t.updateOf === undefined
        ? next
        : { ...next, updateOf: t.updateOf.map((c) => names.column(key, c)) }
    }),
    policies: objects.policies.map(onTable),
    rls: Object.fromEntries(Object.entries(objects.rls).map(([k, mode]) => [names.table(k), mode])),
  }
}

/** A dropped column and the added ones it could be under a new name. */
export interface RenameDrop {
  readonly column: string
  readonly candidates: readonly string[]
}

/** Drops that have one candidate nobody else has, and the rest, which nobody can match but the user. */
export function pairRenames<D extends RenameDrop>(
  drops: readonly D[],
): { readonly pairs: D[]; readonly rest: D[]; readonly added: string[] } {
  const isPair = (d: D): boolean =>
    d.candidates.length === 1 &&
    drops.filter((other) => other.candidates.includes(d.candidates[0]!)).length === 1
  const rest = drops.filter((d) => !isPair(d))
  return {
    pairs: drops.filter(isPair),
    rest,
    added: [...new Set(rest.flatMap((d) => d.candidates))],
  }
}

/** The entries of `renames` that apply between two schemas. */
export function renamesBetween(
  before: SchemaLike | SchemaSnapshot,
  after: SchemaLike,
  renames: Renames,
): Renaming["entries"] {
  const shapeOf = (schema: SchemaLike | SchemaSnapshot): Shape =>
    shapeOfTables(normalizeSchema(splitSchema(schema).tables))
  return renamingOf(renames, shapeOf(before), shapeOf(after)).entries
}

/**
 * For each table the columns `after` drops next to added ones of the same type. No plan is made: it
 * would refuse an added NOT NULL column, which a rename does not add. `decided` are the columns
 * that are known to go.
 */
export function likelyRenames(
  before: SchemaLike | SchemaSnapshot,
  after: SchemaLike,
  options: {
    readonly renames: Renames
    readonly decided: ReadonlySet<string>
    readonly dialect: SQLDialect
  },
): { readonly table: string; readonly drops: readonly RenameDrop[] }[] {
  const old = normalizeSchema(splitSchema(before).tables)
  const next = normalizeSchema(splitSchema(after).tables)
  const renaming = renamingOf(options.renames, shapeOfTables(old), shapeOfTables(next))
  return Object.entries(next).flatMap(([table, { columns }]) => {
    const was = old[renaming.backward.table(table)]?.columns
    if (was === undefined) return []
    const renamed = renaming.columns.get(table) ?? new Map<string, string>()
    const gone = new Set(renamed.values())
    const added = Object.keys(columns).filter((c) => !Object.hasOwn(was, c) && !renamed.has(c))
    const drops = Object.keys(was)
      .filter((c) => !Object.hasOwn(columns, c) && !gone.has(c))
      .filter((c) => !options.decided.has(`${table}.${c}`))
      .map((column) => ({
        column,
        candidates: added.filter((a) =>
          sameType(was[column]!._def, columns[a]!._def, options.dialect),
        ),
      }))
      .filter((d) => d.candidates.length > 0)
    return drops.length === 0 ? [] : [{ table, drops }]
  })
}
