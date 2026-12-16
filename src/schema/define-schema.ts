import type { CreateFunctionNode, CreateTriggerNode, CreateViewNode } from "../ast/ddl-nodes.ts"
import type { TypedFunction } from "../builder/ddl/function.ts"
import { functionKey, triggerKey } from "../migrate/schema-routines.ts"
import type { TablesConfig } from "../sumak.ts"
import type { ColumnBuilder } from "./column.ts"
import type { NamedEnum } from "./named-enum.ts"
import { isTableDefinition } from "./table.ts"

export interface SchemaInput<T extends TablesConfig = TablesConfig> {
  tables: T
  enums?: Readonly<Record<string, readonly string[]>> | readonly NamedEnum<string, any>[]
  views?: Readonly<Record<string, CreateViewNode>>
  functions?: readonly (TypedFunction<any, any> | CreateFunctionNode)[]
  triggers?: readonly CreateTriggerNode[]
}

export interface Schema<T extends TablesConfig = TablesConfig> {
  readonly __brand: "sumak.schema"
  readonly tables: T
  readonly enums: Readonly<Record<string, readonly string[]>>
  readonly views: Readonly<Record<string, CreateViewNode>>
  readonly functions: readonly CreateFunctionNode[]
  readonly triggers: readonly CreateTriggerNode[]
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
  const functions: CreateFunctionNode[] = []
  const seenFunctions = new Set<string>()
  for (const entry of input.functions ?? []) {
    const node = "node" in entry ? entry.node : entry
    if (node.type !== "create_function") {
      throw new Error("defineSchema: functions must be createFunction(...).build() results")
    }
    const key = functionKey(node)
    if (seenFunctions.has(key)) {
      throw new Error(`defineSchema: function "${key}" is defined twice`)
    }
    seenFunctions.add(key)
    functions.push(Object.freeze({ ...node }))
  }
  const triggers: CreateTriggerNode[] = []
  const seenTriggers = new Set<string>()
  for (const node of input.triggers ?? []) {
    if (node.type !== "create_trigger" || !node.table || !node.functionName) {
      throw new Error(
        "defineSchema: triggers must be createTrigger(...).on(table).executeFunction(name).build() results",
      )
    }
    const key = triggerKey(node)
    if (seenTriggers.has(key)) {
      throw new Error(`defineSchema: trigger "${node.name}" on "${node.table}" is defined twice`)
    }
    seenTriggers.add(key)
    triggers.push(Object.freeze({ ...node }))
  }
  return Object.freeze({
    __brand: "sumak.schema" as const,
    tables: input.tables,
    enums: Object.freeze(enums),
    views: Object.freeze(views),
    functions: Object.freeze(functions),
    triggers: Object.freeze(triggers),
  })
}

export function isSchema(value: unknown): value is Schema {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { __brand?: unknown }).__brand === "sumak.schema"
  )
}
