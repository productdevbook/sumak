import type { Driver } from "../driver/types.ts"
import { sqliteDriver } from "./sqlite.ts"
import type { SqliteClient, SqliteDriverOptions } from "./sqlite.ts"

export type { SqliteDriverOptions } from "./sqlite.ts"

/**
 * Minimal surface of `better-sqlite3`'s Database class that sumak uses.
 * The real package is a native module; we depend on nothing at build
 * time. The `.prepare(sql)` / `.all(params)` / `.run(params)` chain is
 * the whole API we exercise.
 */
export interface BetterSqlite3Database {
  prepare(sql: string): BetterSqlite3Statement
  exec(sql: string): void
  /** Closes the database; `db.close()` calls it. */
  close?(): unknown
}

export interface BetterSqlite3Statement {
  /** Whether the statement returns rows; `.all()` throws on one that does not. */
  readonly reader?: boolean
  all(...params: unknown[]): Record<string, unknown>[]
  /** Reads every integer of this statement as a `bigint`. */
  safeIntegers?(on?: boolean): BetterSqlite3Statement
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint }
  /** Present on the real statement; makes `lastInsertRowid` exact beyond 2^53. */
  safeIntegers?(toggleState?: boolean): unknown
  /**
   * better-sqlite3's `.iterate(...params)` returns a synchronous
   * iterator that pulls one row at a time from the native cursor.
   * sumak's streaming adapter bridges this into an `AsyncIterable`
   * so the `for await` protocol and the `Driver.stream()` contract
   * both work.
   */
  iterate(...params: unknown[]): IterableIterator<Record<string, unknown>>
}

/**
 * How the driver sets the database up.
 *
 * ```ts
 * import Database from "better-sqlite3"
 * import { betterSqlite3Driver } from "sumak/drivers/better-sqlite3"
 *
 * const driver = betterSqlite3Driver(new Database("app.db"), {
 *   statementCache: 500,
 *   init: (db) => db.exec("PRAGMA journal_mode = WAL"),
 * })
 * ```
 */
export type BetterSqlite3DriverOptions = SqliteDriverOptions<BetterSqlite3Database>

const CLIENT: SqliteClient<BetterSqlite3Statement> = {
  name: "betterSqlite3Driver",
  stream: "exclusive",
  readExactly: (statement) => void statement.safeIntegers?.(true),
  keepsStar: true,
  countsOwn: true,
}

/**
 * Adapt a `better-sqlite3` Database to sumak's {@link Driver}.
 * better-sqlite3 is synchronous and extremely fast, so we wrap its
 * results in `Promise.resolve` rather than using `async`/await (which
 * always yields at least one microtask).
 *
 * ```ts
 * import Database from "better-sqlite3"
 * import { sumak } from "sumak"
 * import { betterSqlite3Driver } from "sumak/drivers/better-sqlite3"
 * import { sqliteDialect } from "sumak/sqlite"
 *
 * const db = sumak({
 *   dialect: sqliteDialect(),
 *   driver: betterSqlite3Driver(new Database(":memory:")),
 *   schema,
 * })
 * ```
 *
 * The driver is `connection: "single"`: better-sqlite3's own `db.transaction(fn)` is
 * synchronous and rejects an `await` inside the callback, so sumak sends `BEGIN IMMEDIATE` (or
 * `BEGIN <locking>`), COMMIT and ROLLBACK itself and serialises every caller of the database.
 */
export function betterSqlite3Driver(
  db: BetterSqlite3Database,
  options: BetterSqlite3DriverOptions = {},
): Driver {
  return sqliteDriver(db, options, CLIENT)
}
