import type { CreateViewNode } from "../ast/ddl-nodes.ts"
import type { TablesConfig } from "../sumak.ts"
import type { ColumnBuilder } from "./column.ts"
import type { NamedEnum } from "./named-enum.ts"
import { isTableDefinition } from "./table.ts"

export interface SchemaInput<T extends TablesConfig = TablesConfig> {
  tables: T
  enums?: Readonly<Record<string, readonly string[]>> | readonly NamedEnum<string, any>[]
  views?: Readonly<Record<string, CreateViewNode>>
}

export interface Schema<T extends TablesConfig = TablesConfig> {
  readonly __brand: "sumak.schema"
  readonly tables: T
  readonly enums: Readonly<Record<string, readonly string[]>>
  readonly views: Readonly<Record<string, CreateViewNode>>
}

export function defineSchema<T extends TablesConfig>(input: SchemaInput<T>): Schema<T> {
  const enums: Record<string, readonly string[]> = {}
  const enumEntries: [string, readonly string[]][] = Array.isArray(input.enums)
    ? (input.enums as readonly NamedEnum<string, any>[]).map((e) => [e.name, e.values])
    : Object.entries(input.enums ?? {})
  for (const [name, values] of enumEntries) {
    if (name in enums) {
      throw new Error(`defineSchema: enum "${name}" is listed twice`)
    }
    if (new Set(values).size !== values.length) {
      throw new Error(`defineSchema: enum "${name}" has duplicate values`)
    }
    enums[name] = Object.freeze([...values])
  }
  for (const [tableName, table] of Object.entries(input.tables)) {
    const columns = (isTableDefinition(table) ? table.columns : table) as Record<
      string,
      ColumnBuilder<any, any, any>
    >
    for (const [colName, col] of Object.entries(columns)) {
      const enumName = col._def.enumName
      if (enumName !== undefined && !(enumName in enums)) {
        throw new Error(
          `defineSchema: column "${tableName}.${colName}" uses enum "${enumName}" which is not listed in enums`,
        )
      }
    }
  }
  const views: Record<string, CreateViewNode> = {}
  for (const [name, node] of Object.entries(input.views ?? {})) {
    if (node.type !== "create_view" || !node.asSelect) {
      throw new Error(
        `defineSchema: view "${name}" must be a create_view node with a SELECT — use createView("${name}").asSelect(select).build()`,
      )
    }
    if (node.name !== name) {
      throw new Error(
        `defineSchema: view key "${name}" does not match its node name "${node.name}"`,
      )
    }
    views[name] = Object.freeze({ ...node })
  }
  return Object.freeze({
    __brand: "sumak.schema" as const,
    tables: input.tables,
    enums: Object.freeze(enums),
    views: Object.freeze(views),
  })
}

export function isSchema(value: unknown): value is Schema {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { __brand?: unknown }).__brand === "sumak.schema"
  )
}
