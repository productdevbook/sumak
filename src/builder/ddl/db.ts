import type { DDLNode } from "../../ast/ddl-nodes.ts"
import type { ASTNode } from "../../ast/nodes.ts"
import { createIndexFromDef, createTableFromSchema } from "../../migrate/diff.ts"
import { lowerSchema } from "../../migrate/lower.ts"
import { DDLPrinter } from "../../printer/ddl.ts"
import type { AnySchema } from "../../schema/define-schema.ts"
import type { CompiledQuery, SQLDialect } from "../../types.ts"
import { SchemaBuilder } from "./schema-builder.ts"

/** What the DDL functions need of a `sumak()` instance. */
export interface DdlDb {
  dialectName(): SQLDialect
  /** Compiles the SELECT inside CREATE VIEW, so plugins apply to it. */
  compile(node: ASTNode): CompiledQuery
}

/** Builders for CREATE / ALTER / DROP statements, for the dialect of `db`. */
export function ddl(db: Pick<DdlDb, "dialectName">): SchemaBuilder {
  return new SchemaBuilder(db.dialectName())
}

/** Compile a DDL node to SQL for the dialect of `db`. */
export function compileDDL(db: DdlDb, node: DDLNode): CompiledQuery {
  return new DDLPrinter(db.dialectName(), (select) => db.compile(select)).print(node)
}

/** CREATE TABLE and CREATE INDEX statements for every table of the schema of `db`. */
export function generateDDL(
  db: DdlDb & { readonly definition: AnySchema },
  options?: { ifNotExists?: boolean },
): CompiledQuery[] {
  const results: CompiledQuery[] = []
  const printer = new DDLPrinter(db.dialectName(), (select) => db.compile(select))
  const ifNotExists = options?.ifNotExists === true
  for (const [tableName, table] of Object.entries(lowerSchema(db.definition).normalized)) {
    const node = createTableFromSchema(tableName, table)
    results.push(printer.print(ifNotExists ? { ...node, ifNotExists: true } : node))
    for (const idx of table.indexes ?? []) {
      const indexNode = createIndexFromDef(tableName, idx)
      results.push(printer.print(ifNotExists ? { ...indexNode, ifNotExists: true } : indexNode))
    }
  }
  return results
}
