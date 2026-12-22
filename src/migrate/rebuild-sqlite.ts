import type {
  AlterTableAction,
  AlterTableNode,
  ColumnDefinitionNode,
  CreateTableNode,
  CreateTriggerNode,
  DDLNode,
  RebuildCopyNode,
} from "../ast/ddl-nodes.ts"
import type { ExpressionNode } from "../ast/nodes.ts"
import { tableRef } from "../ast/nodes.ts"
import { InvalidMigrationPlanError } from "../errors.ts"
import { mapColumnType } from "../printer/ddl-types.ts"
import { ColumnBuilder } from "../schema/column.ts"
import type { ColumnDef } from "../schema/column.ts"
import { normalizeKeyDef } from "../schema/table.ts"
import type { ForeignKeyDef, NormalizedTable } from "../schema/table.ts"
import { derivedConstraints, materializeConstraints } from "./constraints.ts"
import {
  columnDefinitionFromBuilder,
  createIndexFromDef,
  createTableFromSchema,
  keepLiveProperties,
} from "./diff.ts"
import type { TableDiff } from "./diff.ts"
import { canonicalJson } from "./schema-objects.ts"
import { sameNames } from "./sqlite-text.ts"
import type { DeferrableKey } from "./sqlite-text.ts"

export const REBUILD_PREFIX = "__sumak_new_"

/** What the schema cannot say about a live SQLite table and a rebuild has to carry over. */
export interface SqliteTableFacts {
  readonly autoincrement: boolean
  /** What the text of the table says about the deferral of its foreign keys. */
  readonly deferrable: readonly DeferrableKey[]
  /** The foreign keys to excluded tables that the schema does not declare. */
  readonly foreignKeys: readonly ForeignKeyDef[]
  /** The text of each index in `sqlite_schema`, by name. */
  readonly indexes: ReadonlyMap<string, string>
  readonly triggers: readonly { readonly name: string; readonly sql: string }[]
}

const facts = new WeakMap<object, SqliteTableFacts>()

/** Attach the facts to a table read from a live database; the column map is what a diff keeps by reference. */
export function noteSqliteTable(table: NormalizedTable, found: SqliteTableFacts): void {
  facts.set(table.columns, found)
}

interface RebuildInput {
  name: string
  before: NormalizedTable
  after: NormalizedTable
  /** The plain diff of the table, with every change as the ALTER other databases would take. */
  diff: TableDiff
  typeMigrations: Record<string, ExpressionNode>
  backfills: Record<string, ExpressionNode>
  tableRenames: Record<string, string>
  /** Leave removed columns and narrower types as they are. */
  keepRemoved: boolean
  alterConstraints: boolean
  /** The names, in lower case, of the triggers the plan drops itself; it creates the new ones too. */
  droppedTriggers: ReadonlySet<string>
  /** The triggers of the table that the plan does not change, for a table without live facts. */
  triggers: readonly CreateTriggerNode[]
}

/**
 * The steps that change one SQLite table: the diff's own when ALTER TABLE can make every change,
 * else one rebuild that holds them all.
 */
export function rebuildSqliteTable(input: RebuildInput): TableDiff {
  const diff = withoutKeyActions(input.diff, input.before)
  if (!needsRebuild(input, diff)) return diff

  const { name, before } = input
  const live = facts.get(before.columns)
  const after = withCollations(
    before,
    withDeferral(
      withForeignKeys(
        input.keepRemoved ? withRemoved(input) : input.after,
        live?.foreignKeys ?? [],
        diff,
      ),
      live?.deferrable ?? [],
      diff,
      before,
    ),
    diff,
  )
  const old = tableRef(name)
  const next = tableRef(`${REBUILD_PREFIX}${name}`)
  const table = rebuiltTable(name, after, live?.autoincrement === true)
  const steps: DDLNode[] = [
    ...actionsOf(diff.additive)
      .filter((a) => a.kind === "rename_column")
      .map((a): AlterTableNode => ({ type: "alter_table", table: old, actions: [a] })),
    { ...table, table: next },
    { ...copyRows(input, after, diff), ...droppedKeys(input, table) },
  ]
  if (table.columns.some((c) => c.autoIncrement)) {
    steps.push(
      { type: "rebuild_sequence", phase: "clear", from: old, to: next },
      { type: "rebuild_sequence", phase: "copy", from: old, to: next },
    )
  }
  steps.push(
    { type: "drop_table", table: old, rebuild: true },
    { type: "alter_table", table: next, actions: [{ kind: "rename_table", to: name }] },
    ...(after.indexes ?? []).map((idx) => createIndexFromDef(name, idx)),
  )
  if (input.keepRemoved) {
    for (const idx of before.indexes ?? []) {
      if ((after.indexes ?? []).some((i) => i.name === idx.name)) continue
      const sql = live?.indexes.get(idx.name)
      steps.push(
        sql === undefined
          ? createIndexFromDef(name, idx)
          : { type: "rebuild_object", kind: "index", name: idx.name, sql },
      )
    }
  }
  if (live === undefined) steps.push(...input.triggers)
  for (const t of live?.triggers ?? []) {
    if (input.droppedTriggers.has(t.name.toLowerCase())) continue
    steps.push({ type: "rebuild_object", kind: "trigger", name: t.name, sql: t.sql })
  }
  return {
    ...diff,
    dropKeys: diff.dropKeys.filter((n) => n.type === "drop_index"),
    dropColumns: [],
    additive: steps,
    trailing: [],
  }
}

const actionsOf = (nodes: readonly DDLNode[]): AlterTableAction[] =>
  nodes.flatMap((n) => (n.type === "alter_table" ? n.actions : []))

/** The primary key is compared by its columns, wherever it was declared, so its ALTER steps go. */
function withoutKeyActions(diff: TableDiff, before: NormalizedTable): TableDiff {
  const name = materializeConstraints(before.constraints).find(
    (k) => k.type === "pk_constraint",
  )?.name
  const kept = (nodes: readonly DDLNode[]): DDLNode[] =>
    nodes.flatMap((n): DDLNode[] => {
      if (n.type !== "alter_table") return [n]
      const actions = n.actions.filter(
        (a) =>
          !(a.kind === "add_constraint" && a.constraint.type === "pk_constraint") &&
          !(a.kind === "drop_constraint" && a.name === name),
      )
      return actions.length === 0 ? [] : [{ ...n, actions }]
    })
  return {
    ...diff,
    dropKeys: kept(diff.dropKeys),
    additive: kept(diff.additive),
    trailing: kept(diff.trailing),
  }
}

function primaryKeyOf(table: NormalizedTable): readonly string[] {
  if (table.constraints?.primaryKey !== undefined) {
    return normalizeKeyDef(table.constraints.primaryKey).columns
  }
  return Object.entries(table.columns)
    .filter(([, b]) => b._def.isPrimaryKey)
    .map(([c]) => c)
}

const generatedOf = (def: ColumnDef): string =>
  def.generated === undefined
    ? ""
    : canonicalJson([def.generated.expression, def.generated.stored === true])

/** A plain column that becomes a generated one loses the values it has. */
const replacesValues = (was: ColumnDef, next: ColumnDef): boolean =>
  was.generated === undefined && next.generated !== undefined

function needsRebuild(input: RebuildInput, diff: TableDiff): boolean {
  const { name, before, after, keepRemoved, alterConstraints } = input
  if ((before.strict ?? false) !== (after.strict ?? false)) return true
  if ((before.withoutRowid ?? false) !== (after.withoutRowid ?? false)) return true

  const oldName = (c: string): string => diff.renamedTo.get(c) ?? c
  const key = primaryKeyOf(before).join("\0")
  if (key !== primaryKeyOf(after).map(oldName).join("\0")) return true

  for (const [column, builder] of Object.entries(after.columns)) {
    const was = before.columns[oldName(column)]?._def
    if (was === undefined || (keepRemoved && replacesValues(was, builder._def))) continue
    if (generatedOf(was) !== generatedOf(builder._def)) return true
  }
  if (diff.dropsUnnamed) return true

  const beforeKeys = [
    ...materializeConstraints(before.constraints),
    ...derivedConstraints(name, before.columns, Object.keys(before.columns), "sqlite"),
  ]
  const namedChecks = new Set(
    beforeKeys.flatMap((k) => (k.type === "check_constraint" && k.name ? [k.name] : [])),
  )
  // CREATE TABLE prints a column's CHECK that has no name of its own without one, so DROP
  // CONSTRAINT cannot find it.
  for (const [column, builder] of Object.entries(before.columns)) {
    if (builder._def.check === undefined || builder._def.check.name !== undefined) continue
    for (const k of derivedConstraints(name, { [column]: builder }, [column], "sqlite")) {
      if (k.type === "check_constraint") namedChecks.delete(k.name!)
    }
  }

  const applied = keepRemoved
    ? diff.additive
    : [...diff.dropKeys, ...diff.dropColumns, ...diff.additive]
  return actionsOf([...applied, ...diff.trailing]).some((a) => {
    switch (a.kind) {
      case "add_column":
        return !canAddColumn(a.column)
      case "drop_column": {
        const def = before.columns[a.column]!._def
        return (
          def.isPrimaryKey ||
          def.isUnique ||
          def.references !== undefined ||
          facts.get(before.columns)?.foreignKeys.some((f) => f.columns.includes(a.column)) === true
        )
      }
      case "alter_column":
        return !(
          alterConstraints &&
          (a.set.type === "set_not_null" || a.set.type === "drop_not_null")
        )
      case "add_constraint":
        return !(alterConstraints && a.constraint.type === "check_constraint")
      case "drop_constraint":
        return !(alterConstraints && namedChecks.has(a.name))
      default:
        return false
    }
  })
}

const CONSTANT = /^(?:[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?|'(?:[^']|'')*'|null|true|false)$/i

function isConstant(value: ExpressionNode): boolean {
  if (value.type === "literal") return true
  return value.type === "raw" && value.params.length === 0 && CONSTANT.test(value.sql.trim())
}

/** What `ALTER TABLE … ADD COLUMN` takes on SQLite. */
function canAddColumn(column: ColumnDefinitionNode): boolean {
  if (column.primaryKey || column.unique || column.generatedAs?.stored) return false
  if (column.defaultTo === undefined) return true
  return column.references === undefined && isConstant(column.defaultTo)
}

/** The desired table plus what a plan that skips destructive steps leaves alone. */
function withRemoved(input: RebuildInput): NormalizedTable {
  const { before, after, diff } = input
  const columns: Record<string, ColumnBuilder<any, any, any>> = {}
  for (const [name, builder] of Object.entries(after.columns)) {
    const old = before.columns[diff.renamedTo.get(name) ?? name]
    const was = old?._def
    if (old !== undefined && replacesValues(old._def, builder._def)) {
      columns[name] = old
      continue
    }
    const planned = actionsOf(diff.additive).some(
      (a) => a.kind === "alter_column" && a.column === name && a.set.type === "set_data_type",
    )
    if (was === undefined || planned || was.dataType === builder._def.dataType) {
      columns[name] = builder
      continue
    }
    const { dialectTypes: _types, ...def } = builder._def
    columns[name] = new ColumnBuilder(was.dataType, {
      ...def,
      dataType: was.dataType,
      ...(was.dialectTypes === undefined ? {} : { dialectTypes: was.dialectTypes }),
    })
  }
  for (const name of diff.removed) columns[name] = before.columns[name]!
  return { ...after, columns }
}

/** A key whose column goes away goes with it. */
function withForeignKeys(
  table: NormalizedTable,
  keys: readonly ForeignKeyDef[],
  diff: TableDiff,
): NormalizedTable {
  const newNames = new Map([...diff.renamedTo].map(([to, from]) => [from, to]))
  const carried = keys
    .map((f) => ({ ...f, columns: f.columns.map((c) => newNames.get(c) ?? c) }))
    .filter((f) => f.columns.every((c) => Object.hasOwn(table.columns, c)))
  if (carried.length === 0) return table
  const { constraints } = table
  return {
    ...table,
    constraints: {
      ...constraints,
      foreignKeys: [...(constraints?.foreignKeys ?? []), ...carried],
    },
  }
}

/** A collation the schema took back is written as BINARY, so that the rebuild does not take it for a lost one. */
function withCollations(
  before: NormalizedTable,
  after: NormalizedTable,
  diff: TableDiff,
): NormalizedTable {
  const table = keepLiveProperties(before, after, diff.renamedTo, "sqlite")
  return {
    ...table,
    columns: Object.fromEntries(
      Object.entries(table.columns).map(([name, builder]) => {
        const def = builder._def
        const was = before.columns[diff.renamedTo.get(name) ?? name]?._def
        if (was?.collation === undefined || def.collation !== undefined) return [name, builder]
        return [name, new ColumnBuilder(def.dataType, { ...def, collation: "BINARY" })]
      }),
    ),
  }
}

/**
 * A key the schema gives no deferral keeps the one it has in the database. One the schema took back
 * is written as NOT DEFERRABLE, so that the rebuild does not take it for a lost one.
 */
function withDeferral(
  table: NormalizedTable,
  keys: readonly DeferrableKey[],
  diff: TableDiff,
  before: NormalizedTable,
): NormalizedTable {
  const newNames = new Map([...diff.renamedTo].map(([to, from]) => [from, to]))
  const takenBack: DeferrableKey[] = [
    ...Object.entries(before.columns).map(([column, b]) => ({
      columns: [column],
      deferrable: b._def.references?.deferrable,
    })),
    ...(before.constraints?.foreignKeys ?? []),
  ].flatMap(({ columns, deferrable }): DeferrableKey[] =>
    deferrable ? [{ columns, deferrable: false }] : [],
  )
  const deferred = [...keys.filter((k) => k.deferrable), ...takenBack].map((k) => ({
    ...k,
    columns: k.columns.map((c) => newNames.get(c) ?? c),
  }))
  if (deferred.length === 0) return table
  const liveOf = (columns: readonly string[]) =>
    deferred.find((k) => sameNames(k.columns, columns))?.deferrable
  const { constraints } = table
  return {
    ...table,
    columns: Object.fromEntries(
      Object.entries(table.columns).map(([column, builder]) => {
        const ref = builder._def.references
        const deferrable = ref === undefined ? undefined : (ref.deferrable ?? liveOf([column]))
        if (ref === undefined || deferrable === ref.deferrable) return [column, builder]
        const def = { ...builder._def, references: { ...ref, deferrable } }
        return [column, new ColumnBuilder(def.dataType, def)]
      }),
    ),
    ...(constraints?.foreignKeys === undefined
      ? {}
      : {
          constraints: {
            ...constraints,
            foreignKeys: constraints.foreignKeys.map((f) => {
              const deferrable = f.deferrable ?? liveOf(f.columns)
              return deferrable === undefined ? f : { ...f, deferrable }
            }),
          },
        }),
  }
}

interface ForeignKey {
  readonly columns: string[]
  readonly table: string
}

const foreignKeysIn = (node: CreateTableNode): ForeignKey[] => [
  ...node.columns.flatMap((c) =>
    c.references === undefined ? [] : [{ columns: [c.name], table: c.references.table }],
  ),
  ...node.constraints.flatMap((c) =>
    c.type === "fk_constraint" ? [{ columns: c.columns, table: c.references.table }] : [],
  ),
]

/** The keys of `before` that `next` lacks, with the names that hold when the rows are copied. */
function droppedKeys(
  { name, before, diff, tableRenames }: RebuildInput,
  next: CreateTableNode,
): Pick<RebuildCopyNode, "droppedKeys"> {
  const newNames = new Map([...diff.renamedTo].map(([to, from]) => [from, to]))
  const id = (k: ForeignKey): string => canonicalJson([[...k.columns].sort(), k.table])
  const kept = new Set(foreignKeysIn(next).map(id))
  const dropped = foreignKeysIn(createTableFromSchema(name, before))
    .map((k) => ({
      columns: k.columns.map((c) => newNames.get(c) ?? c),
      table: tableRenames[k.table] ?? k.table,
    }))
    .filter((k) => !kept.has(id(k)))
    .filter((k) => k.columns.every((c) => next.columns.some((n) => n.name === c)))
  return dropped.length === 0 ? {} : { droppedKeys: dropped }
}

function rebuiltTable(
  name: string,
  after: NormalizedTable,
  autoincrement: boolean,
): CreateTableNode {
  const node: CreateTableNode = { ...createTableFromSchema(name, after), rebuildOf: name }
  const key = primaryKeyOf(after)
  if (!autoincrement || key.length !== 1 || after.withoutRowid) return node
  const { dataType, dialectTypes } = after.columns[key[0]!]!._def
  if (mapColumnType("sqlite", dataType, dialectTypes).type.toLowerCase() !== "integer") return node
  return {
    ...node,
    columns: node.columns.map((c) =>
      c.name === key[0] ? { ...c, primaryKey: true, autoIncrement: true } : c,
    ),
    constraints: node.constraints.filter((c) => c.type !== "pk_constraint"),
  }
}

function copyRows(input: RebuildInput, after: NormalizedTable, diff: TableDiff): RebuildCopyNode {
  const { name, before, typeMigrations, backfills } = input
  const columns: RebuildCopyNode["columns"] = []
  const left = input.keepRemoved ? [] : [...diff.removed]
  const retyped = new Set(
    actionsOf(diff.additive).flatMap((a) =>
      a.kind === "alter_column" && a.set.type === "set_data_type" && a.set.recollates !== "only"
        ? [a.column]
        : [],
    ),
  )
  const becomesStrict = after.strict === true && before.strict !== true
  for (const [column, builder] of Object.entries(after.columns)) {
    const was = before.columns[diff.renamedTo.get(column) ?? column]?._def
    if (columnDefinitionFromBuilder(column, builder).generatedAs !== undefined) {
      if (was !== undefined && replacesValues(was, builder._def)) left.push(column)
      continue
    }
    const existed = was !== undefined
    const key = `${name}.${column}`
    // An entry left over from an earlier migration must not convert the values a second time.
    const converts = retyped.has(column) || becomesStrict
    const value = existed ? (converts ? typeMigrations[key] : undefined) : backfills[key]
    if (value !== undefined) columns.push({ name: column, value })
    else if (existed) columns.push({ name: column })
  }
  const rowid =
    !before.withoutRowid &&
    !after.withoutRowid &&
    ![...Object.keys(before.columns), ...Object.keys(after.columns)].some(
      (c) => c.toLowerCase() === "rowid",
    )
  if (columns.length === 0 && !rowid) {
    throw new InvalidMigrationPlanError(
      `cannot rebuild table "${name}": it has no column in common with the schema, so no row can be copied`,
    )
  }
  const narrows = actionsOf(diff.additive).some(
    (a) => a.kind === "alter_column" && a.set.type === "set_data_type" && a.set.narrowing === true,
  )
  return {
    type: "rebuild_copy",
    from: tableRef(name),
    to: tableRef(`${REBUILD_PREFIX}${name}`),
    rowid,
    columns,
    ...(left.length === 0 ? {} : { left }),
    ...(narrows || left.length > 0 ? { destructive: true } : {}),
    replaces: [...(input.keepRemoved ? [] : diff.dropColumns), ...diff.additive, ...diff.trailing],
  }
}
