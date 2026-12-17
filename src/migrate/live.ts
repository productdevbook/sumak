import type { Sumak } from "../sumak.ts"
import type { SchemaLike } from "./diff.ts"
import { readLivePg } from "./live-pg.ts"
import { readLiveSqlite } from "./live-sqlite.ts"

export interface LiveSchemaOptions {
  /** PostgreSQL schema to read and migrate. Defaults to `public`. Ignored on SQLite. */
  readonly namespace?: string
}

export interface LiveSchema {
  /**
   * The live database as a diff input. Every piece that matches the desired schema is the
   * desired schema's own definition, so `diffSchemas(before, desired)` emits only what differs.
   */
  readonly before: SchemaLike
  /**
   * Live objects the desired schema does not contain, which the diff would drop. Only kinds
   * the desired schema manages are listed: tables and columns always, enums, views,
   * functions, triggers, row level security and policies when `defineSchema` was given them.
   */
  readonly removals: readonly string[]
  /** Things the desired schema declares that cannot be compared with the live database. */
  readonly warnings: readonly string[]
}

/**
 * Read the live database into the `before` side of `diffSchemas`.
 *
 * The catalog stores defaults, checks, views and policies in its own spelling, so they are never
 * compared with the schema's AST. On PostgreSQL the desired schema is created in a scratch schema
 * inside a transaction that is always rolled back, both sides are read back through the catalog,
 * and a piece is taken as unchanged when the two reads are equal. Nothing is written to the
 * database. The `sumak` instance needs a driver.
 */
export async function readLiveSchema<DB>(
  db: Sumak<DB>,
  desired: SchemaLike,
  options: LiveSchemaOptions = {},
): Promise<LiveSchema> {
  switch (db.dialectName()) {
    case "pg":
      return readLivePg(db, desired, options.namespace ?? "public")
    case "sqlite":
      return readLiveSqlite(db, desired)
    default:
      throw new Error(
        `readLiveSchema: reading a live ${db.dialectName()} database is not supported yet`,
      )
  }
}
