import { InvalidSchemaError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import { splitTableKey } from "./table-key.ts"
import { isNormalizedRecord, markNormalized } from "./table.ts"
import type { NormalizedTable } from "./table.ts"

/** The database a table entry names with the table option `catalog`. */
export function catalogOf(entry: unknown): string | undefined {
  if (entry === null || typeof entry !== "object") return undefined
  const catalog = (entry as { catalog?: unknown }).catalog
  return typeof catalog === "string" ? catalog : undefined
}

/** The tables the migration owns: a table in another database is never created, altered, dropped or compared. */
export function withoutCatalogTables<T extends Record<string, unknown>>(tables: T): T {
  const entries = Object.entries(tables)
  if (!entries.some(([, entry]) => catalogOf(entry) !== undefined)) return tables
  const own = Object.fromEntries(entries.filter(([, entry]) => catalogOf(entry) === undefined)) as T
  return isNormalizedRecord(tables)
    ? (markNormalized(own as Record<string, NormalizedTable>) as unknown as T)
    : own
}

export function checkCatalogs(tables: Readonly<Record<string, NormalizedTable>>): void {
  for (const [key, table] of Object.entries(tables)) {
    const catalog = (table as { catalog?: unknown }).catalog
    if (catalog === undefined) continue
    if (typeof catalog !== "string" || catalog === "" || catalog.includes("\0")) {
      throw new InvalidSchemaError(
        `defineSchema: the catalog of table "${key}" must be a non-empty database name`,
      )
    }
  }
}

/** MySQL has no third name part: a database is the schema level, so `catalog` and a schema in the key say the same thing twice. */
export function assertCatalogDialect(
  tables: Readonly<Record<string, NormalizedTable>>,
  dialect: SQLDialect,
): void {
  if (dialect !== "mysql") return
  for (const [key, table] of Object.entries(tables)) {
    if (table.catalog !== undefined && splitTableKey(key).schema !== undefined) {
      throw new InvalidSchemaError(
        `table "${key}" has a catalog and a schema-qualified key; on MySQL a database is the schema level, so use the key "${splitTableKey(key).name}" with catalog "${table.catalog}" or the key "${key}" without a catalog`,
      )
    }
  }
}
