import type {
  AlterSequenceNode,
  CreateSchemaNode,
  CreateSequenceNode,
  DDLNode,
  DropSchemaNode,
  DropSequenceNode,
} from "../ast/ddl-nodes.ts"
import { UnsupportedDialectFeatureError } from "../errors.ts"
import { ownerOf, resolveSequence, sameSequence } from "../schema/sequence.ts"
import type { SequenceDef } from "../schema/sequence.ts"
import { splitTableKey } from "../schema/table-key.ts"
import type { SQLDialect } from "../types.ts"

export type SequencesMap = Readonly<Record<string, SequenceDef>>

export interface NamespaceDiff {
  create: DDLNode[]
  drop: DDLNode[]
}

export function diffNamespaces(
  before: readonly string[],
  after: readonly string[],
  ignoreRemovals: boolean,
): NamespaceDiff {
  const had = new Set(before)
  const wants = new Set(after)
  const create = after
    .filter((name) => !had.has(name))
    .map((name): CreateSchemaNode => ({ type: "create_schema", name }))
  const drop = ignoreRemovals
    ? []
    : before
        .filter((name) => !wants.has(name))
        .reverse()
        .map((name): DropSchemaNode => ({ type: "drop_schema", name, ifExists: true }))
  return { create, drop }
}

export function createSequenceNode(key: string, def: SequenceDef): CreateSequenceNode {
  const { schema, name } = splitTableKey(key)
  const node: CreateSequenceNode = { type: "create_sequence", name }
  if (schema !== undefined) node.schema = schema
  if (def.as !== undefined) node.dataType = def.as
  if (def.increment !== undefined) node.increment = def.increment
  if (def.minValue !== undefined) node.minValue = def.minValue
  if (def.maxValue !== undefined) node.maxValue = def.maxValue
  if (def.start !== undefined) node.start = def.start
  if (def.cache !== undefined) node.cache = def.cache
  if (def.cycle === true) node.cycle = true
  return node
}

export function ownedByNode(key: string, def: SequenceDef | undefined): AlterSequenceNode {
  const { schema, name } = splitTableKey(key)
  const node: AlterSequenceNode = { type: "alter_sequence", name }
  if (schema !== undefined) node.schema = schema
  if (def?.ownedBy === undefined) {
    node.ownedBy = "NONE"
    return node
  }
  const owner = ownerOf(def.ownedBy)
  const table = splitTableKey(owner.table)
  node.ownedBy = {
    table: table.name,
    column: owner.column,
    ...(table.schema === undefined ? {} : { schema: table.schema }),
  }
  return node
}

function alterNode(key: string, before: SequenceDef, after: SequenceDef): AlterSequenceNode {
  const { schema, name } = splitTableKey(key)
  const node: AlterSequenceNode = { type: "alter_sequence", name }
  if (schema !== undefined) node.schema = schema
  const b = resolveSequence(before)
  const a = resolveSequence(after)
  if (a.dataType !== b.dataType) node.dataType = a.dataType
  if (a.increment !== b.increment) node.increment = Number(a.increment)
  if (a.min !== b.min) node.minValue = after.minValue ?? null
  if (a.max !== b.max) node.maxValue = after.maxValue ?? null
  if (a.start !== b.start) node.start = Number(a.start)
  if (a.cache !== b.cache) node.cache = Number(a.cache)
  if (a.cycle !== b.cycle) node.cycle = a.cycle
  return node
}

export interface SequenceDiff {
  create: DDLNode[]
  alter: DDLNode[]
  owned: DDLNode[]
  drop: DDLNode[]
}

export function diffSequences(
  before: SequencesMap,
  after: SequencesMap,
  ignoreRemovals: boolean,
): SequenceDiff {
  const out: SequenceDiff = { create: [], alter: [], owned: [], drop: [] }
  for (const [key, def] of Object.entries(after)) {
    const old = before[key]
    if (old === undefined) {
      out.create.push(createSequenceNode(key, def))
      if (def.ownedBy !== undefined) out.owned.push(ownedByNode(key, def))
      continue
    }
    if (!sameSequence(old, def)) out.alter.push(alterNode(key, old, def))
    if (old.ownedBy !== def.ownedBy) out.owned.push(ownedByNode(key, def))
  }
  if (!ignoreRemovals) {
    for (const key of Object.keys(before).reverse()) {
      if (key in after) continue
      const { schema, name } = splitTableKey(key)
      const node: DropSequenceNode = { type: "drop_sequence", name, ifExists: true }
      if (schema !== undefined) node.schema = schema
      out.drop.push(node)
    }
  }
  return out
}

/** MySQL and SQLite have no schemas inside a database: a database is made outside sumak and is not diffed. */
export function assertNamespacesSupported(
  dialect: SQLDialect | undefined,
  objects: {
    readonly schemas: readonly string[]
    readonly sequences: SequencesMap
    readonly tables: Iterable<string>
    readonly roles?: Readonly<Record<string, unknown>>
    readonly grants?: readonly unknown[]
  },
): void {
  if (dialect === undefined) return
  if (dialect !== "pg") {
    if (Object.keys(objects.roles ?? {}).length > 0 || (objects.grants?.length ?? 0) > 0) {
      throw new UnsupportedDialectFeatureError(dialect, "roles and grants in a schema definition")
    }
  }
  if (dialect !== "pg") {
    if (Object.keys(objects.sequences).length > 0) {
      throw new UnsupportedDialectFeatureError(dialect, "sequences in a schema definition")
    }
  }
  if (dialect !== "mysql" && dialect !== "sqlite") return
  if (objects.schemas.length > 0) {
    throw new UnsupportedDialectFeatureError(dialect, "schemas (namespaces) in a schema definition")
  }
  for (const key of objects.tables) {
    if (splitTableKey(key).schema !== undefined) {
      throw new UnsupportedDialectFeatureError(
        dialect,
        `DDL for the schema-qualified table "${key}"`,
      )
    }
  }
}
