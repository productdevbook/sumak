import type { CreatePolicyNode, CreateTriggerNode, CreateViewNode } from "../ast/ddl-nodes.ts"
import type { ExpressionNode, SelectNode } from "../ast/nodes.ts"
import { mapExpression, mapNames } from "../query/map-names.ts"
import { ColumnBuilder } from "../schema/column.ts"
import type { ColumnDef } from "../schema/column.ts"
import type { AnySchema } from "../schema/define-schema.ts"
import { cased, nameMapOf } from "../schema/name-map.ts"
import type { NameMap, TableNames } from "../schema/name-map.ts"
import { mapPartitionBy } from "../schema/partitions.ts"
import { ownerOf } from "../schema/sequence.ts"
import type { SequenceDef } from "../schema/sequence.ts"
import { joinTableKey } from "../schema/table-key.ts"
import { markNormalized } from "../schema/table.ts"
import type {
  ExcludeDef,
  ForeignKeyDef,
  Fts5Options,
  IndexColumn,
  IndexDef,
  NormalizedTable,
  PrimaryKeyDef,
  TableConstraints,
  UniqueDef,
} from "../schema/table.ts"

/** A schema's tables and objects with every column written under the name the database gives it. */
export interface Lowered {
  readonly normalized: Readonly<Record<string, NormalizedTable>>
  readonly views: Readonly<Record<string, CreateViewNode>>
  readonly sequences: Readonly<Record<string, SequenceDef>>
  readonly triggers: readonly CreateTriggerNode[]
  readonly policies: readonly CreatePolicyNode[]
}

const lowered = new WeakMap<object, Lowered>()

const asExpression = (node: ExpressionNode): never => ({ node }) as never

function columnOf(names: NameMap, table: string, column: string): string {
  const entry = Object.hasOwn(names.tables, table) ? names.tables[table] : undefined
  return entry?.toDb.get(column) ?? column
}

function lowerColumn(def: ColumnDef, self: string, names: NameMap): ColumnDef {
  const next: { -readonly [K in keyof ColumnDef]: ColumnDef[K] } = { ...def }
  const expression = (node: ExpressionNode): ExpressionNode => mapExpression(node, names, self)
  if (def.references !== undefined) {
    next.references = {
      ...def.references,
      column: columnOf(names, def.references.table, def.references.column),
    }
  }
  if (def.check?.node !== undefined) next.check = { ...def.check, node: expression(def.check.node) }
  if (def.defaultExpression !== undefined)
    next.defaultExpression = expression(def.defaultExpression)
  if (def.generated !== undefined) {
    next.generated = { ...def.generated, expression: expression(def.generated.expression) }
  }
  return next
}

function lowerExpression<E extends { readonly node?: ExpressionNode } | string | undefined>(
  value: E,
  self: string,
  names: NameMap,
): E {
  if (value === undefined || typeof value === "string") return value
  const node = (value as { node?: ExpressionNode }).node
  return (node === undefined ? value : asExpression(mapExpression(node, names, self))) as E
}

function lowerKey<K extends PrimaryKeyDef | UniqueDef>(def: K, toDb: (c: string) => string): K {
  if (Array.isArray(def)) return (def as readonly string[]).map(toDb) as unknown as K
  const obj = def as { readonly columns: readonly string[] }
  return { ...obj, columns: obj.columns.map(toDb) } as unknown as K
}

function lowerConstraints(
  constraints: TableConstraints,
  self: string,
  names: NameMap,
  table: TableNames,
): TableConstraints {
  const toDb = (c: string): string => table.toDb.get(c) ?? c
  const out: { -readonly [K in keyof TableConstraints]: TableConstraints[K] } = { ...constraints }
  if (constraints.primaryKey !== undefined) out.primaryKey = lowerKey(constraints.primaryKey, toDb)
  if (constraints.uniques !== undefined)
    out.uniques = constraints.uniques.map((u) => lowerKey(u, toDb))
  if (constraints.checks !== undefined) {
    out.checks = constraints.checks.map((c) => ({
      ...c,
      expression: lowerExpression(c.expression, self, names),
    }))
  }
  if (constraints.foreignKeys !== undefined) {
    out.foreignKeys = constraints.foreignKeys.map((fk): ForeignKeyDef => ({
      ...fk,
      columns: fk.columns.map(toDb),
      references: {
        ...fk.references,
        columns: fk.references.columns.map((c) => columnOf(names, fk.references.table, c)),
      },
    }))
  }
  if (constraints.excludes !== undefined) {
    out.excludes = constraints.excludes.map((e): ExcludeDef => ({
      ...e,
      elements: e.elements.map((el) => ({
        ...el,
        expr: typeof el.expr === "string" ? toDb(el.expr) : lowerExpression(el.expr, self, names),
      })),
      ...(e.where === undefined ? {} : { where: lowerExpression(e.where, self, names) }),
    }))
  }
  return out
}

function lowerIndex(
  index: IndexDef,
  self: string,
  names: NameMap,
  table: Pick<TableNames, "toDb">,
): IndexDef {
  const toDb = (c: string): string => table.toDb.get(c) ?? c
  const columns = index.columns.map((c): IndexColumn =>
    typeof c === "string"
      ? toDb(c)
      : {
          ...c,
          ...(c.column === undefined ? {} : { column: toDb(c.column) }),
          ...(c.expression === undefined
            ? {}
            : { expression: lowerExpression(c.expression, self, names) }),
        },
  )
  return {
    ...index,
    columns,
    ...(index.include === undefined ? {} : { include: index.include.map(toDb) }),
    ...(index.where === undefined ? {} : { where: lowerExpression(index.where, self, names) }),
  }
}

function lowerSearch(fts5: Fts5Options, names: NameMap, table: TableNames): Fts5Options {
  const { content, contentRowid, unindexed } = fts5
  return {
    ...fts5,
    ...(content === undefined || contentRowid === undefined
      ? {}
      : { contentRowid: columnOf(names, content, contentRowid) }),
    ...(unindexed === undefined ? {} : { unindexed: unindexed.map((c) => table.toDb.get(c) ?? c) }),
  }
}

function lowerTable(key: string, table: NormalizedTable, names: NameMap): NormalizedTable {
  const own = names.tables[key]!
  const columns: Record<string, ColumnBuilder<any, any, any>> = {}
  for (const [column, builder] of Object.entries(table.columns)) {
    const def = lowerColumn(builder._def, key, names)
    columns[own.toDb.get(column) ?? column] = new ColumnBuilder(def.dataType, def)
  }
  return {
    columns,
    ...(table.constraints === undefined
      ? {}
      : { constraints: lowerConstraints(table.constraints, key, names, own) }),
    ...(table.indexes === undefined
      ? {}
      : { indexes: table.indexes.map((i) => lowerIndex(i, key, names, own)) }),
    ...(table.comment === undefined ? {} : { comment: table.comment }),
    ...(table.catalog === undefined ? {} : { catalog: table.catalog }),
    ...(table.strict ? { strict: true } : {}),
    ...(table.withoutRowid ? { withoutRowid: true } : {}),
    ...(table.fts5 === undefined ? {} : { fts5: lowerSearch(table.fts5, names, own) }),
    ...(table.partitionBy === undefined
      ? {}
      : { partitionBy: mapPartitionBy(table.partitionBy, (c) => own.toDb.get(c) ?? c) }),
    ...(table.partitions === undefined ? {} : { partitions: table.partitions }),
  }
}

function renameOutputs(select: SelectNode, names: NameMap): SelectNode {
  const columns = select.columns.map((item): ExpressionNode => {
    const current =
      item.type === "column_ref"
        ? (item.alias ?? item.column)
        : "alias" in item
          ? item.alias
          : undefined
    if (current === undefined) return item
    const wanted = cased(current, names.casing)
    return wanted === current ? item : ({ ...item, alias: wanted } as ExpressionNode)
  })
  return { ...select, columns }
}

function lowerView(key: string, view: CreateViewNode, names: NameMap): CreateViewNode {
  if (view.asSelect === undefined) return view
  const select = mapNames(view.asSelect, names)
  const own = Object.hasOwn(names.tables, key) ? names.tables[key]! : { toDb: new Map() }
  return {
    ...view,
    asSelect: renameOutputs(select, names),
    ...(view.indexes === undefined
      ? {}
      : { indexes: view.indexes.map((i) => lowerIndex(i, key, names, own)) }),
  }
}

function lowerSequence(def: SequenceDef, names: NameMap): SequenceDef {
  if (def.ownedBy === undefined) return def
  const owner = ownerOf(def.ownedBy)
  return { ...def, ownedBy: `${owner.table}.${columnOf(names, owner.table, owner.column)}` }
}

export function lowerSchema(schema: AnySchema): Lowered {
  const cached = lowered.get(schema)
  if (cached !== undefined) return cached
  const names = nameMapOf(schema)
  const result: Lowered = names.differs
    ? {
        normalized: markNormalized(
          Object.fromEntries(
            Object.entries(schema.normalized as Record<string, NormalizedTable>).map(([k, t]) => [
              k,
              lowerTable(k, t, names),
            ]),
          ),
        ),
        views: Object.fromEntries(
          Object.entries(schema.objects.views as Record<string, CreateViewNode>).map(([k, v]) => [
            k,
            lowerView(k, v, names),
          ]),
        ),
        sequences: Object.fromEntries(
          Object.entries(schema.objects.sequences ?? {}).map(([k, d]) => [
            k,
            lowerSequence(d as SequenceDef, names),
          ]),
        ),
        triggers: schema.objects.triggers.map((t: CreateTriggerNode) => {
          const table = names.tables[joinTableKey(t.schema, t.table)]
          return {
            ...t,
            ...(t.updateOf === undefined || table === undefined
              ? {}
              : { updateOf: t.updateOf.map((c) => table.toDb.get(c) ?? c) }),
            ...(t.when === undefined
              ? {}
              : { when: mapExpression(t.when, names, joinTableKey(t.schema, t.table)) }),
            ...(t.body === undefined
              ? {}
              : {
                  body: Object.fromEntries(
                    Object.entries(t.body).map(([dialect, statements]) => [
                      dialect,
                      (statements ?? []).map((s) =>
                        mapExpression(s, names, joinTableKey(t.schema, t.table)),
                      ),
                    ]),
                  ),
                }),
          }
        }),
        policies: schema.objects.policies.map((p: CreatePolicyNode) => ({
          ...p,
          ...(p.using === undefined
            ? {}
            : { using: mapExpression(p.using, names, joinTableKey(p.schema, p.table)) }),
          ...(p.withCheck === undefined
            ? {}
            : { withCheck: mapExpression(p.withCheck, names, joinTableKey(p.schema, p.table)) }),
        })),
      }
    : {
        normalized: schema.normalized,
        views: schema.objects.views,
        sequences: schema.objects.sequences ?? {},
        triggers: schema.objects.triggers,
        policies: schema.objects.policies,
      }
  lowered.set(schema, result)
  return result
}
