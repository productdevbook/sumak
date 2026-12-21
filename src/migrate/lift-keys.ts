import type {
  AlterTableAction,
  AlterTableNode,
  ColumnDefinitionNode,
  CreateIndexNode,
  DDLNode,
  ForeignKeyConstraintNode,
  TableConstraintNode,
} from "../ast/ddl-nodes.ts"
import type { TableRefNode } from "../ast/nodes.ts"
import { InvalidMigrationPlanError } from "../errors.ts"
import { mapColumnType } from "../printer/ddl-types.ts"
import type { ColumnDef } from "../schema/column.ts"
import { joinTableKey } from "../schema/table-key.ts"
import type { NormalizedTable } from "../schema/table.ts"
import { primaryKeyName } from "../utils/constraint-name.ts"
import {
  createIndexFromDef,
  defaultNodeFromDef,
  derivedConstraints,
  dropIndexNode,
  materializeConstraints,
  shapeOf,
  tableRefOf,
} from "./diff.ts"

type Tables = Record<string, NormalizedTable>

const keyOf = (ref: TableRefNode): string => joinTableKey(ref.schema, ref.name)

const alter = (table: string, action: AlterTableAction): AlterTableNode => ({
  type: "alter_table",
  table: tableRefOf(table),
  actions: [action],
})

/** What the plan does to a name before a column of it is altered. */
class Moves {
  readonly #tables = new Map<string, string>()
  readonly #columns = new Map<string, string>()
  readonly #droppedColumns = new Set<string>()
  readonly #droppedKeys = new Set<string>()
  readonly #droppedIndexes = new Set<string>()
  readonly #droppedTables = new Set<string>()

  constructor(nodes: readonly DDLNode[]) {
    for (const n of nodes) {
      if (n.type === "drop_table") this.#droppedTables.add(keyOf(n.table))
      if (n.type === "drop_index")
        this.#droppedIndexes.add(`${joinTableKey(n.schema, n.table ?? "")}.${n.name}`)
      if (n.type !== "alter_table") continue
      const table = keyOf(n.table)
      for (const a of n.actions) {
        if (a.kind === "rename_table") this.#tables.set(table, joinTableKey(n.table.schema, a.to))
        if (a.kind === "rename_column") this.#columns.set(`${table}.${a.from}`, a.to)
        if (a.kind === "drop_column") this.#droppedColumns.add(`${table}.${a.column}`)
        if (a.kind === "drop_constraint") this.#droppedKeys.add(`${table}.${a.name}`)
      }
    }
  }

  table(key: string): string {
    return this.#tables.get(key) ?? key
  }

  column(table: string, column: string): string {
    return this.#columns.get(`${table}.${column}`) ?? column
  }

  dropsTable(table: string): boolean {
    return this.#droppedTables.has(table)
  }

  dropsKey(table: string, name: string | undefined, columns: readonly string[]): boolean {
    return (
      (name !== undefined && this.#droppedKeys.has(`${table}.${name}`)) ||
      columns.some((c) => this.#droppedColumns.has(`${table}.${c}`))
    )
  }

  dropsIndex(table: string, name: string): boolean {
    return this.#droppedIndexes.has(`${table}.${name}`)
  }
}

interface LiveKey {
  table: string
  node: TableConstraintNode
  columns: string[]
}

interface LiveForeignKey {
  table: string
  node: ForeignKeyConstraintNode
  refTable: string
}

/** Every key the database still has when the first column is altered, under the names it then has. */
function liveKeys(
  dialect: "mysql" | "mssql",
  before: Tables,
  moves: Moves,
): { keys: LiveKey[]; foreign: LiveForeignKey[] } {
  const keys: LiveKey[] = []
  const foreign: LiveForeignKey[] = []
  for (const [was, entry] of Object.entries(before)) {
    const table = moves.table(was)
    if (moves.dropsTable(table)) continue
    const nodes = [
      ...materializeConstraints(entry.constraints),
      ...derivedConstraints(was, entry.columns, Object.keys(entry.columns), dialect),
      ...columnPrimaryKey(entry),
    ]
    for (const node of nodes) {
      if (node.type === "exclude_constraint") continue
      if (node.type === "check_constraint") {
        const columns = Object.keys(entry.columns)
          .filter((c) => mentions(node.expression, c))
          .map((c) => moves.column(table, c))
        if (!moves.dropsKey(table, node.name, columns)) keys.push({ table, node, columns })
        continue
      }
      const columns = node.columns.map((c) => moves.column(table, c))
      if (moves.dropsKey(table, node.name, columns)) continue
      if (node.type !== "fk_constraint") {
        keys.push({ table, node: { ...node, columns }, columns })
        continue
      }
      const refTable = moves.table(joinTableKey(node.references.schema, node.references.table))
      const target = tableRefOf(refTable)
      foreign.push({
        table,
        refTable,
        node: {
          ...node,
          columns,
          references: {
            ...node.references,
            table: target.name,
            columns: node.references.columns.map((c) => moves.column(refTable, c)),
          },
        },
      })
    }
  }
  return { keys, foreign }
}

function columnPrimaryKey(table: NormalizedTable): TableConstraintNode[] {
  if (table.constraints?.primaryKey !== undefined) return []
  const columns = Object.entries(table.columns)
    .filter(([, b]) => b._def.isPrimaryKey)
    .map(([c]) => c)
  return columns.length === 0 ? [] : [{ type: "pk_constraint", columns }]
}

/** Whether an expression reads a column, by its node or by its name in raw SQL. */
function mentions(value: unknown, column: string): boolean {
  if (value === null || typeof value !== "object") return false
  if (Array.isArray(value)) return value.some((v) => mentions(v, column))
  const node = value as Record<string, unknown>
  if (node.type === "column_ref" && node.column === column) return true
  if (node.type === "raw" && typeof node.sql === "string") {
    const name = column.toLowerCase()
    if (
      node.sql
        .toLowerCase()
        .split(/[^\p{L}\p{N}_$@#]+/u)
        .includes(name) ||
      node.sql.toLowerCase().includes(`[${name}]`)
    ) {
      return true
    }
  }
  return Object.values(node).some((v) => mentions(v, column))
}

/**
 * MySQL, MariaDB and SQL Server refuse to alter a column that a key uses. Take the keys off before
 * the first such step and put them back, under the same names, after the last one. MySQL needs it
 * for foreign keys only; SQL Server also for the primary key, unique and check constraints,
 * indexes and the default.
 */
export function liftKeys(
  dialect: "mysql" | "mssql",
  nodes: readonly DDLNode[],
  before: Tables,
  after: Tables,
): DDLNode[] {
  const types = new Map<string, Set<string>>()
  const nullability = new Map<string, Set<string>>()
  const note = (into: Map<string, Set<string>>, table: string, column: string): void => {
    if (!into.has(table)) into.set(table, new Set())
    into.get(table)!.add(column)
  }
  for (const n of nodes) {
    if (n.type !== "alter_table") continue
    for (const a of n.actions) {
      if (a.kind !== "alter_column") continue
      if (a.set.type === "set_data_type") note(types, keyOf(n.table), a.column)
      else if (
        dialect === "mssql" &&
        (a.set.type === "set_not_null" || a.set.type === "drop_not_null")
      ) {
        note(nullability, keyOf(n.table), a.column)
      }
    }
  }
  if (types.size === 0 && nullability.size === 0) return [...nodes]

  const retyped = (table: string, columns: readonly string[]): boolean =>
    columns.some((c) => types.get(table)?.has(c) === true)
  const altered = (table: string, columns: readonly string[]): boolean =>
    retyped(table, columns) || columns.some((c) => nullability.get(table)?.has(c) === true)

  const moves = new Moves(nodes)
  const { keys, foreign } = liveKeys(dialect, before, moves)
  const lifted: { drop: DDLNode; add: DDLNode[] }[] = []

  const unique = dialect === "mssql" ? keys.filter((k) => k.node.type !== "check_constraint") : []
  const usesKey = (refTable: string, columns: readonly string[]): boolean =>
    unique.some(
      (k) =>
        k.table === refTable &&
        altered(k.table, k.columns) &&
        k.columns.length === columns.length &&
        k.columns.every((c) => columns.includes(c)),
    )
  for (const f of foreign) {
    const changes =
      retyped(f.table, f.node.columns) || retyped(f.refTable, f.node.references.columns)
    if (!changes && !usesKey(f.refTable, f.node.references.columns)) continue
    if (changes) assertBothSides(dialect, f, types, after)
    const name = nameOf(dialect, f.table, f.node)
    lifted.push({
      drop: alter(f.table, { kind: "drop_constraint", name, relax: true, foreignKey: true }),
      add: [alter(f.table, { kind: "add_constraint", constraint: f.node })],
    })
  }
  if (dialect === "mssql") {
    for (const type of ["pk_constraint", "unique_constraint", "check_constraint"] as const) {
      for (const k of keys) {
        if (k.node.type !== type) continue
        if (
          type === "unique_constraint" ? !altered(k.table, k.columns) : !retyped(k.table, k.columns)
        )
          continue
        lifted.push(liftKey(k))
      }
    }
    lifted.push(...liftIndexes(before, moves, altered), ...liftDefaults(nodes, after, types))
  }

  // A new foreign key has to wait until both of its columns have their type and the key is back.
  const busy = (refTable: string, columns: readonly string[]): boolean =>
    retyped(refTable, columns) || usesKey(refTable, columns)
  const waits = (table: string, a: AlterTableAction): boolean =>
    a.kind === "add_constraint" &&
    a.constraint.type === "fk_constraint" &&
    (retyped(table, a.constraint.columns) || referencesBusy(a.constraint))
  const referencesBusy = ({ references: r }: ForeignKeyConstraintNode): boolean =>
    busy(joinTableKey(r.schema, r.table), r.columns)

  const waiting = (c: TableConstraintNode): boolean =>
    c.type === "fk_constraint" && referencesBusy(c)
  const newKeysOf = (
    table: string,
    columns: readonly ColumnDefinitionNode[],
  ): TableConstraintNode[] =>
    derivedConstraints(
      table,
      after[table]?.columns ?? {},
      columns.map((c) => c.name),
      dialect,
    )

  const late: DDLNode[] = []
  const steps: { node: DDLNode; alters: boolean }[] = []
  for (const n of nodes) {
    if (n.type === "create_table") {
      const table = keyOf(n.table)
      const inline = newKeysOf(table, n.columns).filter(waiting)
      const early = [...inline, ...n.constraints.filter(waiting)]
      late.push(...early.map((constraint) => alter(table, { kind: "add_constraint", constraint })))
      const keyed = new Set(inline.flatMap((c) => ("columns" in c ? c.columns : [])))
      const node: DDLNode = {
        ...n,
        columns: n.columns.map((c) => (keyed.has(c.name) ? withoutReference(c) : c)),
        constraints: n.constraints.filter((c) => !waiting(c)),
      }
      steps.push({ node: early.length === 0 ? n : node, alters: false })
      continue
    }
    if (n.type !== "alter_table") {
      steps.push({ node: n, alters: false })
      continue
    }
    const table = keyOf(n.table)
    const rest: AlterTableAction[] = []
    const keysAdded: AlterTableAction[] = []
    const byColumn = new Map<string, AlterTableAction[]>()
    for (const a of n.actions) {
      const early = a.kind === "add_column" ? newKeysOf(table, [a.column]).filter(waiting) : []
      if (waits(table, a)) late.push({ ...n, actions: [a] })
      else if (a.kind === "add_column" && early.length > 0) {
        rest.push({ ...a, column: withoutReference(a.column) })
        late.push(
          ...early.map((constraint) => alter(table, { kind: "add_constraint", constraint })),
        )
      } else if (a.kind === "alter_column" && altered(table, [a.column])) {
        if (!byColumn.has(a.column)) byColumn.set(a.column, [])
        byColumn.get(a.column)!.push(a)
      } else if (a.kind === "add_constraint") keysAdded.push(a)
      else rest.push(a)
    }
    if (byColumn.size === 0) rest.push(...keysAdded.splice(0))
    if (rest.length > 0) steps.push({ node: { ...n, actions: rest }, alters: false })
    for (const actions of byColumn.values()) {
      steps.push({ node: { ...n, actions }, alters: true })
    }
    if (keysAdded.length > 0) steps.push({ node: { ...n, actions: keysAdded }, alters: false })
  }
  if (lifted.length === 0 && late.length === 0) return [...nodes]
  const first = steps.findIndex((s) => s.alters)
  const last = steps.findLastIndex((s) => s.alters)
  // The lifted steps use the new names, also those of a table that is altered later.
  const between = steps.slice(first, last + 1).map((s) => s.node)
  return [
    ...steps.slice(0, first).map((s) => s.node),
    ...between.filter(isRename),
    ...lifted.map((l) => l.drop),
    ...between.filter((n) => !isRename(n)),
    ...lifted.toReversed().flatMap((l) => l.add),
    ...steps.slice(last + 1).map((s) => s.node),
    ...late,
  ]
}

const isRename = (n: DDLNode): boolean =>
  n.type === "alter_table" && n.actions.every((a) => a.kind === "rename_column")

function withoutReference(column: ColumnDefinitionNode): ColumnDefinitionNode {
  const { references: _references, ...rest } = column
  return rest
}

function nameOf(dialect: string, table: string, node: TableConstraintNode): string {
  if (node.name !== undefined) return node.name
  const columns = node.type === "check_constraint" ? [] : "columns" in node ? node.columns : []
  const kind = { fk_constraint: "foreign key", unique_constraint: "unique constraint" } as Record<
    string,
    string
  >
  throw new InvalidMigrationPlanError(
    `cannot change the type of a column on ${dialect}: the ${kind[node.type] ?? "check constraint"} on "${table}"${columns.length === 0 ? "" : ` (${columns.join(", ")})`} uses it and has no name to drop it by. Give it a \`name\` in the schema, or read the names with readLiveSchema().`,
  )
}

function liftKey(k: LiveKey): { drop: DDLNode; add: DDLNode[] } {
  if (k.node.type === "pk_constraint") {
    const name = k.node.name ?? primaryKeyName(tableRefOf(k.table).name)
    return {
      drop: alter(
        k.table,
        k.node.name === undefined
          ? { kind: "drop_primary_key" }
          : { kind: "drop_constraint", name: k.node.name, relax: true },
      ),
      add: [alter(k.table, { kind: "add_constraint", constraint: { ...k.node, name } })],
    }
  }
  return {
    drop: alter(k.table, {
      kind: "drop_constraint",
      name: nameOf("mssql", k.table, k.node),
      relax: true,
    }),
    add: [alter(k.table, { kind: "add_constraint", constraint: k.node })],
  }
}

function liftIndexes(
  before: Tables,
  moves: Moves,
  altered: (table: string, columns: readonly string[]) => boolean,
): { drop: DDLNode; add: DDLNode[] }[] {
  const out: { drop: DDLNode; add: DDLNode[] }[] = []
  for (const [was, entry] of Object.entries(before)) {
    const table = moves.table(was)
    if (moves.dropsTable(table)) continue
    for (const idx of entry.indexes ?? []) {
      if (moves.dropsIndex(table, idx.name)) continue
      const own = createIndexFromDef(table, idx)
      const node: CreateIndexNode = {
        ...own,
        columns: own.columns.map((c) =>
          c.column === undefined ? c : { ...c, column: moves.column(table, c.column) },
        ),
        ...(own.include === undefined
          ? {}
          : { include: own.include.map((c) => moves.column(table, c)) }),
      }
      const used = Object.keys(entry.columns)
        .map((c) => moves.column(table, c))
        .filter(
          (c) =>
            node.columns.some((i) => i.column === c || mentions(i.expression, c)) ||
            node.include?.includes(c) === true ||
            mentions(node.where, c),
        )
      if (!altered(table, used)) continue
      out.push({ drop: { ...dropIndexNode(table, idx.name), recreated: true }, add: [node] })
    }
  }
  return out
}

/** A default goes with the old type; one the plan sets anyway is not put back here. */
function liftDefaults(
  nodes: readonly DDLNode[],
  after: Tables,
  types: ReadonlyMap<string, ReadonlySet<string>>,
): { drop: DDLNode; add: DDLNode[] }[] {
  const planned = new Set<string>()
  const actions = new Map<string, AlterTableAction>()
  for (const n of nodes) {
    if (n.type !== "alter_table") continue
    for (const a of n.actions) {
      if (a.kind !== "alter_column") continue
      const key = `${keyOf(n.table)}.${a.column}`
      if (a.set.type === "set_default" || a.set.type === "drop_default") planned.add(key)
      if (a.set.type === "set_data_type") actions.set(key, a)
    }
  }
  const out: { drop: DDLNode; add: DDLNode[] }[] = []
  for (const [table, columns] of types) {
    for (const column of columns) {
      const key = `${table}.${column}`
      const def = after[table]?.columns[column]?._def
      const value = def === undefined ? undefined : defaultNodeFromDef(def)
      const changes = planned.has(key)
      if (value === undefined && !changes) continue
      const source = actions.get(key)
      const definition =
        source?.kind === "alter_column" && source.definition !== undefined
          ? { definition: source.definition }
          : {}
      out.push({
        drop: alter(table, {
          kind: "alter_column",
          column,
          set: { type: "drop_default" },
          ...definition,
        }),
        add:
          changes || value === undefined
            ? []
            : [
                alter(table, {
                  kind: "alter_column",
                  column,
                  set: { type: "set_default", value },
                  ...definition,
                }),
              ],
      })
    }
  }
  return out
}

function assertBothSides(
  dialect: "mysql" | "mssql",
  f: LiveForeignKey,
  types: ReadonlyMap<string, ReadonlySet<string>>,
  after: Tables,
): void {
  const typeOf = (def: ColumnDef | undefined): string | undefined =>
    def === undefined
      ? undefined
      : mapColumnType(dialect, def.dataType, def.dialectTypes, shapeOf(def))
          .type.toLowerCase()
          .replace(/^integer$/, "int")
  f.node.columns.forEach((column, i) => {
    const refColumn = f.node.references.columns[i]!
    const own = types.get(f.table)?.has(column) === true
    const other = types.get(f.refTable)?.has(refColumn) === true
    if (own === other) return
    const ownType = typeOf(after[f.table]?.columns[column]?._def)
    const otherType = typeOf(after[f.refTable]?.columns[refColumn]?._def)
    if (ownType !== undefined && ownType === otherType) return
    const changed = own ? `"${f.table}"."${column}"` : `"${f.refTable}"."${refColumn}"`
    const still = own ? `"${f.refTable}"."${refColumn}"` : `"${f.table}"."${column}"`
    throw new InvalidMigrationPlanError(
      `cannot change the type of ${changed} on ${dialect}: foreign key ${f.node.name === undefined ? "" : `"${f.node.name}" `}on "${f.table}" (${f.node.columns.join(", ")}) → "${f.refTable}" (${f.node.references.columns.join(", ")}) also uses ${still}, whose type does not change in the schema. Change both columns to the same type.`,
    )
  })
}
