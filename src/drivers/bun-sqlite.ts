import type { Driver } from "../driver/types.ts"
import { sqliteDriver } from "./sqlite.ts"
import type {
  SqliteClient,
  SqliteDatabase,
  SqliteDriverOptions,
  SqliteStatement,
} from "./sqlite.ts"

export type { SqliteDriverOptions } from "./sqlite.ts"

/** What sumak calls on a `Statement` of `bun:sqlite`. */
export interface BunSqliteStatement extends SqliteStatement {
  safeIntegers(enabled: boolean): unknown
  finalize(): void
}

/** What sumak calls on a `Database` of `bun:sqlite`. */
export interface BunSqliteDatabase extends SqliteDatabase<BunSqliteStatement> {}

/**
 * How the driver sets the database up.
 *
 * ```ts
 * import { Database } from "bun:sqlite"
 * import { bunSqliteDriver } from "sumak/drivers/bun-sqlite"
 *
 * const driver = bunSqliteDriver(new Database("app.db"), {
 *   foreignKeys: false,
 *   init: (db) => db.exec("PRAGMA journal_mode = WAL"),
 * })
 * ```
 */
export type BunSqliteDriverOptions<Db extends BunSqliteDatabase = BunSqliteDatabase> =
  SqliteDriverOptions<Db>

const CLIENT: SqliteClient<BunSqliteStatement> = {
  name: "bunSqliteDriver",
  stream: "interleaved",
  readExactly: (statement) => void statement.safeIntegers(true),
  // The connection stays open until its last statement is finalized.
  release: (statement) => statement.finalize(),
  keepsStar: false,
  // Bun 1.3 adds the rows its triggers wrote.
  countsOwn: false,
}

/**
 * Adapt a `Database` of Bun's own `bun:sqlite` to sumak's {@link Driver}. Needs Bun 1.3 or newer.
 *
 * ```ts
 * import { Database } from "bun:sqlite"
 * import { sumak } from "sumak"
 * import { bunSqliteDriver } from "sumak/drivers/bun-sqlite"
 * import { sqliteDialect } from "sumak/sqlite"
 *
 * const db = sumak({
 *   dialect: sqliteDialect(),
 *   driver: bunSqliteDriver(new Database("app.db")),
 *   schema,
 * })
 * const users = await db.selectFrom("users").select("id", "name").many()
 * ```
 *
 * An integer past 2^53 is read exactly for a `bigint()` column; one that a raw statement returns is
 * rounded, as `bun:sqlite` does. The client is synchronous: a statement blocks the event loop, and
 * `timeoutMs` on one is refused.
 */
export function bunSqliteDriver<Db extends BunSqliteDatabase>(
  db: Db,
  options: BunSqliteDriverOptions<Db> = {},
): Driver {
  return sqliteDriver(db, options, CLIENT)
}
