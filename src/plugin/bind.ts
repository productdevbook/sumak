import { InvalidConfigError } from "../errors.ts"
import type { NameMap } from "../schema/name-map.ts"
import type { NormalizedTable } from "../schema/table.ts"
import type { PluginSchema } from "./types.ts"

/** What a plugin sees of the schema when it is bound: the key behind a database name. */
export function pluginSchema(
  names: NameMap,
  definitions: Readonly<Record<string, NormalizedTable>>,
): PluginSchema {
  const tables = new Set(Object.keys(definitions))
  return {
    hasTable: (table) => tables.has(table) || Object.hasOwn(names.tables, table),
    keyOf(table, databaseName) {
      const entry = Object.hasOwn(names.tables, table) ? names.tables[table] : undefined
      if (entry !== undefined) return entry.toKey.get(databaseName)
      return tables.has(table) ? undefined : databaseName
    },
    databaseNames(column) {
      const found = Object.values(names.tables).map((table) => table.toDb.get(column))
      return [...new Set(found.filter((name) => name !== undefined))]
    },
    columnsOf(table) {
      if (!tables.has(table)) return undefined
      return Object.fromEntries(
        Object.entries(definitions[table]!.columns).map(([key, column]) => [key, column._def]),
      )
    },
  }
}

/**
 * The key of the column a plugin defaults to, found through the database name it prints. Every
 * listed table must hold it under one key; a table the schema lacks is left to the target check.
 */
export function defaultKey(
  schema: PluginSchema,
  plugin: string,
  option: string,
  tables: readonly string[],
  databaseName: string,
): string {
  let found: { readonly table: string; readonly key: string } | undefined
  for (const table of tables) {
    if (!schema.hasTable(table)) continue
    const key = schema.keyOf(table, databaseName)
    if (key === undefined) {
      throw new InvalidConfigError(
        `${plugin}: table "${table}" has no column that prints "${databaseName}"; name it with the ${option} option`,
        option,
      )
    }
    if (found !== undefined && found.key !== key) {
      throw new InvalidConfigError(
        `${plugin}: "${databaseName}" is ${found.table}.${found.key} and ${table}.${key}; the ${option} option takes one key, so give the tables the same one`,
        option,
      )
    }
    found ??= { table, key }
  }
  return found?.key ?? databaseName
}
