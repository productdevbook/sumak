import type { Driver } from "../driver/types.ts"
import { sqliteDriver } from "./sqlite.ts"
import type {
  SqliteClient,
  SqliteDatabase,
  SqliteDriverOptions,
  SqliteStatement,
} from "./sqlite.ts"

export type { SqliteDriverOptions } from "./sqlite.ts"

/** What sumak calls on a `StatementSync` of `node:sqlite`. */
export interface NodeSqliteStatement extends SqliteStatement {
  setReadBigInts(enabled: boolean): void
}

/** What sumak calls on a `DatabaseSync` of `node:sqlite`. */
export interface NodeSqliteDatabase extends SqliteDatabase<NodeSqliteStatement> {}

/**
 * How the driver sets the database up.
 *
 * ```ts
 * import { DatabaseSync } from "node:sqlite"
 * import { nodeSqliteDriver } from "sumak/drivers/node-sqlite"
 *
 * const driver = nodeSqliteDriver(new DatabaseSync("app.db"), {
 *   foreignKeys: false,
 *   init: (db) => db.exec("PRAGMA journal_mode = WAL"),
 * })
 * ```
 */
export type NodeSqliteDriverOptions<Db extends NodeSqliteDatabase = NodeSqliteDatabase> =
  SqliteDriverOptions<Db>

const CLIENT: SqliteClient<NodeSqliteStatement> = {
  name: "nodeSqliteDriver",
  stream: "interleaved",
  readExactly: (statement) => statement.setReadBigInts(true),
  // Its rows have no prototype.
  plain: (row) => ({ ...row }),
  // It counts the columns before SQLite prepares the statement anew.
  keepsStar: false,
  // Node 22 reads the count before a statement with RETURNING has set it.
  countsOwn: false,
}

/**
 * Adapt a `DatabaseSync` of Node's own `node:sqlite` to sumak's {@link Driver}. Needs Node 22.13
 * or newer, where the module works without a flag.
 *
 * ```ts
 * import { DatabaseSync } from "node:sqlite"
 * import { sumak } from "sumak"
 * import { nodeSqliteDriver } from "sumak/drivers/node-sqlite"
 * import { sqliteDialect } from "sumak/sqlite"
 *
 * const db = sumak({
 *   dialect: sqliteDialect(),
 *   driver: nodeSqliteDriver(new DatabaseSync("app.db")),
 *   schema,
 * })
 * const users = await db.selectFrom("users").select("id", "name").many()
 * ```
 *
 * An integer past 2^53 is read exactly for a `bigint()` column; for one that a raw statement
 * returns, `node:sqlite` throws `ERR_OUT_OF_RANGE` rather than round it. The client is synchronous:
 * a statement blocks the event loop, and `timeoutMs` on one is refused.
 */
export function nodeSqliteDriver<Db extends NodeSqliteDatabase>(
  db: Db,
  options: NodeSqliteDriverOptions<Db> = {},
): Driver {
  return sqliteDriver(db, options, CLIENT)
}
