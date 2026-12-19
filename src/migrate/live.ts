import { UnsupportedDialectFeatureError } from "../errors.ts"
import type { MigrationDb } from "./db.ts"
import type { SchemaLike } from "./diff.ts"
import { readLiveMssql } from "./live-mssql.ts"
import { readLiveMysql } from "./live-mysql.ts"
import { readLivePg } from "./live-pg.ts"
import { readLiveSqlite } from "./live-sqlite.ts"

export interface LiveSchemaOptions {
  /**
   * PostgreSQL schema (default `public`), SQL Server schema (default `dbo`) or MySQL database
   * (default: the connection's current database) to read. Ignored on SQLite.
   */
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
 * database. SQL Server does the same with scratch tables in the live schema, and compares a view's
 * stored text with the text the printer produces. MySQL cannot roll back DDL, so the desired tables
 * are created as session TEMPORARY tables on one pinned connection and dropped again; foreign keys
 * are compared from their definitions, and an existing view is not compared. The `sumak`
 * instance needs a driver; on MySQL one with `transaction()`.
 */
export async function readLiveSchema(
  db: MigrationDb,
  desired: SchemaLike,
  options: LiveSchemaOptions = {},
): Promise<LiveSchema> {
  switch (db.dialectName()) {
    case "pg":
      return readLivePg(db, desired, options.namespace ?? "public")
    case "sqlite":
      return readLiveSqlite(db, desired)
    case "mysql":
      return readLiveMysql(db, desired, options.namespace)
    case "mssql":
      return readLiveMssql(db, desired, options.namespace ?? "dbo")
    default:
      throw new UnsupportedDialectFeatureError(db.dialectName(), "readLiveSchema")
  }
}
