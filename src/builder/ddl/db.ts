import type { CreateVirtualTableNode, DDLNode } from "../../ast/ddl-nodes.ts"
import type { ASTNode } from "../../ast/nodes.ts"
import type { DialectLike } from "../../dialect/types.ts"
import { createSearchTable, isSearchTable } from "../../migrate/diff-fts5.ts"
import { createIndexFromDef, createTableFromSchema } from "../../migrate/diff.ts"
import { lowerSchema } from "../../migrate/lower.ts"
import { partitionTables } from "../../migrate/partitions.ts"
import {
  assertNamespacesSupported,
  createSequenceNode,
  ownedByNode,
} from "../../migrate/schema-namespaces.ts"
import { diffEnums } from "../../migrate/schema-objects.ts"
import { createRoleNode, diffGrants } from "../../migrate/schema-roles.ts"
import { DDLPrinter } from "../../printer/ddl.ts"
import { withoutCatalogTables } from "../../schema/catalog.ts"
import type { AnySchema } from "../../schema/define-schema.ts"
import { syncTriggers } from "../../schema/fts5-sync.ts"
import { assertPartitionNames } from "../../schema/partitions.ts"
import type { CompiledQuery, SQLDialect } from "../../types.ts"
import { asNestedStatement } from "../../utils/nested-statement.ts"
import { SchemaBuilder } from "./schema-builder.ts"

/** What the DDL functions need of a `sumak()` instance. */
export interface DdlDb {
  dialectName(): SQLDialect
  /** The dialect with its version, so features newer than the minimum are checked. */
  readonly dialect?: DialectLike
  /** Compiles the SELECT inside CREATE VIEW, so plugins apply to it. */
  compile(node: ASTNode): CompiledQuery
}

/** Builders for CREATE / ALTER / DROP statements, for the dialect of `db`. */
export function ddl(db: Pick<DdlDb, "dialectName">): SchemaBuilder {
  return new SchemaBuilder(db.dialectName())
}

function selectPrinter(db: DdlDb): (select: ASTNode) => CompiledQuery {
  return (select) => asNestedStatement(() => db.compile(select))
}

/** Compile a DDL node to SQL for the dialect of `db`. */
export function compileDDL(db: DdlDb, node: DDLNode): CompiledQuery {
  return new DDLPrinter(db.dialectName(), selectPrinter(db), db.dialect).print(node)
}

/** PostgreSQL has no `CREATE TYPE IF NOT EXISTS`. */
function unlessDuplicate(sql: string): string {
  let tag = "$sumak$"
  for (let i = 1; sql.includes(tag); i++) tag = `$sumak${i}$`
  return `DO ${tag} BEGIN ${sql}; EXCEPTION WHEN duplicate_object THEN NULL; END ${tag}`
}

/**
 * CREATE SCHEMA, CREATE SEQUENCE, CREATE TYPE (the schema's enums, PostgreSQL only), CREATE TABLE
 * and CREATE INDEX statements for the schema of `db`, in the order they can run. An FTS5 table comes
 * with the triggers that keep it in step.
 */
export function generateDDL(
  db: DdlDb & { readonly definition: AnySchema },
  options?: { ifNotExists?: boolean },
): CompiledQuery[] {
  const results: CompiledQuery[] = []
  const printer = new DDLPrinter(db.dialectName(), selectPrinter(db), db.dialect)
  const ifNotExists = options?.ifNotExists === true
  const lowered = lowerSchema(db.definition)
  const tables = withoutCatalogTables(lowered.normalized)
  assertPartitionNames(tables)
  const schemas = db.definition.objects.schemas ?? []
  assertNamespacesSupported(db.dialectName(), {
    schemas,
    sequences: lowered.sequences,
    tables: Object.keys(tables),
    roles: db.definition.objects.roles ?? {},
    grants: db.definition.objects.grants ?? [],
  })
  for (const [name, def] of Object.entries(db.definition.objects.roles ?? {})) {
    results.push(printer.print(createRoleNode(name, def)))
  }
  for (const name of schemas) {
    const node: DDLNode = ifNotExists
      ? { type: "create_schema", name, ifNotExists: true }
      : { type: "create_schema", name }
    results.push(printer.print(node))
  }
  for (const [key, def] of Object.entries(lowered.sequences)) {
    const node = createSequenceNode(key, def)
    results.push(printer.print(ifNotExists ? { ...node, ifNotExists: true } : node))
  }
  if (db.dialectName() === "pg") {
    for (const node of diffEnums({}, db.definition.objects.enums).create) {
      const query = printer.print(node)
      results.push(ifNotExists ? { ...query, sql: unlessDuplicate(query.sql) } : query)
    }
  }
  const search: [string, CreateVirtualTableNode][] = []
  for (const [tableName, table] of Object.entries(tables)) {
    if (isSearchTable(table)) {
      search.push([tableName, createSearchTable(tableName, table)])
      continue
    }
    const node = createTableFromSchema(tableName, table)
    for (const created of [node, ...partitionTables(tableName, table)]) {
      results.push(printer.print(ifNotExists ? { ...created, ifNotExists: true } : created))
    }
    for (const idx of table.indexes ?? []) {
      const indexNode = createIndexFromDef(tableName, idx)
      results.push(printer.print(ifNotExists ? { ...indexNode, ifNotExists: true } : indexNode))
    }
  }
  for (const [name, node] of search) {
    results.push(printer.print(ifNotExists ? { ...node, ifNotExists: true } : node))
    for (const trigger of syncTriggers(name, tables[name]!)) {
      const query = printer.print(trigger)
      results.push(
        ifNotExists
          ? { ...query, sql: query.sql.replace("CREATE TRIGGER", "CREATE TRIGGER IF NOT EXISTS") }
          : query,
      )
    }
  }
  for (const [key, def] of Object.entries(lowered.sequences)) {
    if (def.ownedBy !== undefined) results.push(printer.print(ownedByNode(key, def)))
  }
  const grants = diffGrants([], db.definition.objects.grants ?? [], new Set()).grant
  for (const node of grants) results.push(printer.print(node))
  return results
}
