import { compileDDL } from "../builder/ddl/db.ts"
import type { Dialect } from "../dialect/types.ts"
import { diffSchemas } from "../migrate/diff.ts"
import type { AnySchema } from "../schema/define-schema.ts"
import { nameMapOf } from "../schema/name-map.ts"
import { sumak } from "../sumak.ts"

/** What describing a SQL file needs of a schema, as plain data that crosses threads. */
export interface SchemaInfo {
  /** The name each column key of a table prints, by table key. */
  readonly tables: Readonly<Record<string, Readonly<Record<string, string>>>>
  /** The statements that create the schema in an empty database. */
  readonly ddl: readonly string[]
}

export function schemaInfo(schema: AnySchema, dialect: Dialect): SchemaInfo {
  const db = sumak({ dialect, schema })
  const names = nameMapOf(schema)
  // Describing a query runs none, and MySQL may ask for a privilege to create a trigger.
  const nodes = diffSchemas({}, schema, { dialect }).filter(
    (node) => dialect.name === "pg" || node.type !== "create_trigger",
  )
  return {
    ddl: nodes.map((node) => compileDDL(db, node).sql),
    tables: Object.fromEntries(
      Object.keys(schema.normalized).map((key) => [
        key,
        Object.fromEntries(names.tables[key]!.toDb),
      ]),
    ),
  }
}

/** The column key that prints `name` in a table, if the schema has it. */
export function columnKeyOf(schema: SchemaInfo, table: string, name: string): string | undefined {
  if (!Object.hasOwn(schema.tables, table)) return undefined
  return Object.entries(schema.tables[table]!).find(([, printed]) => printed === name)?.[0]
}
