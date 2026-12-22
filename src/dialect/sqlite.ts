import { SQLITE_ERRORS } from "../driver/error-readers.ts"
import { sqliteColumnType } from "../printer/ddl-types.ts"
import { SqlitePrinter } from "../printer/sqlite.ts"
import { SQLITE_CAPABILITIES } from "./capabilities.ts"
import { makeDialect, rejectOptions } from "./make.ts"
import { SQLITE_REFUSED } from "./refused.ts"
import type { Dialect } from "./types.ts"

export interface SqliteOptions {
  /** The oldest SQLite you run, as a string such as `"3.45"`. The default is 3.45. */
  readonly version?: string
}

/**
 * SQLite dialect factory.
 *
 * Identifier quoting uses double quotes (`"id"`), parameter placeholders
 * are `?` (positional), and the printer recognises SQLite-specific
 * behaviour: no native ARRAY types, no `LATERAL`, no `MERGE`, no
 * multi-table `DELETE` (per-row), `INSERT … ON CONFLICT DO …` is
 * supported but without `DO UPDATE SET ... WHERE` until SQLite ≥
 * 3.40. The `RETURNING` clause works from SQLite 3.35.
 *
 * ```ts
 * import { defineSchema, serial, sumak, text } from "sumak"
 * import { sqliteDialect } from "sumak/sqlite"
 *
 * const schema = defineSchema({
 *   tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
 * })
 *
 * const db = sumak({ dialect: sqliteDialect(), schema })
 * ```
 *
 * Pair with `better-sqlite3` via the `sumak/drivers/better-sqlite3`
 * adapter for end-to-end execution.
 */
export function sqliteDialect(options?: SqliteOptions): Dialect<"sqlite"> {
  rejectOptions("sqlite", options, ["version"])
  return makeDialect<"sqlite">("sqlite", undefined, options?.version, {
    refused: SQLITE_REFUSED,
    errors: SQLITE_ERRORS,
    columnType: sqliteColumnType,
    capabilities: () => SQLITE_CAPABILITIES,
    printer: (dialect) => new SqlitePrinter(dialect),
  })
}
