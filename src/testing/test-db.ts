import type { BetterSqlite3Database } from "../drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../drivers/better-sqlite3.ts"
import type { PgliteDatabase } from "../drivers/pglite.ts"
import { pgliteDriver } from "../drivers/pglite.ts"
import { applyMigration } from "../migrate/runner.ts"
import { pgDialect } from "../pg.ts"
import type { AnySchema } from "../schema/define-schema.ts"
import { sqliteDialect } from "../sqlite.ts"
import type { Sumak, Transaction } from "../sumak.ts"
import { sumak } from "../sumak.ts"
import type { SQLDialect } from "../types.ts"

/**
 * A `sumak()` instance on a database of its own, with everything `schema` declares created in it.
 * You open the database, a `PGlite` or a `better-sqlite3` one, and it has to be empty; sumak
 * imports neither. `db.close()` closes it, and `db.use()` adds the plugins of your application.
 *
 * ```ts
 * import { PGlite } from "@electric-sql/pglite"
 * import { testDb } from "sumak/testing"
 *
 * await using app = await testDb(schema, new PGlite())
 * await app.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).exec()
 * ```
 *
 * @experimental
 */
export function testDb<S extends AnySchema>(
  schema: S,
  client: PgliteDatabase,
): Promise<Sumak<S, "pg">>
export function testDb<S extends AnySchema>(
  schema: S,
  client: BetterSqlite3Database,
): Promise<Sumak<S, "sqlite">>
export async function testDb<S extends AnySchema>(
  schema: S,
  client: PgliteDatabase | BetterSqlite3Database,
): Promise<Sumak<S, "pg"> | Sumak<S, "sqlite">> {
  const db =
    "prepare" in client
      ? sumak({ dialect: sqliteDialect(), driver: betterSqlite3Driver(client), schema })
      : sumak({ dialect: pgDialect(), driver: pgliteDriver(client), schema })
  await applyMigration(db, {}, schema)
  return db
}

/**
 * What {@link testTransaction} resolves.
 *
 * ```ts
 * import type { TestTransaction } from "sumak/testing"
 *
 * let t: TestTransaction<typeof schema, "pg"> | undefined
 * export const afterEach = () => t?.rollback()
 * ```
 *
 * @experimental
 */
export interface TestTransaction<S extends AnySchema, D extends SQLDialect = SQLDialect> {
  /** The instance the test, and the code it tests, run their statements on. */
  readonly db: Transaction<S, D>
  /**
   * Rolls everything back, for a test runner without `await using`. A second call does nothing.
   *
   * ```ts
   * import { testTransaction } from "sumak/testing"
   *
   * const t = await testTransaction(db)
   * await t.db.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).exec()
   * await t.rollback()
   * ```
   */
  rollback(): Promise<void>
  /** The same as {@link rollback}, called by `await using`. */
  [Symbol.asyncDispose](): Promise<void>
}

/**
 * One transaction around a test, rolled back when the test is over, whatever its outcome: the
 * tests share a database and none sees the rows of another.
 *
 * ```ts
 * import { testTransaction } from "sumak/testing"
 *
 * await using t = await testTransaction(db)
 * await t.db.transaction(async (trx) => {
 *   await trx.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).exec()
 * })
 * await t.db.selectFrom("users").select("name").many() // the user is there until the block ends
 * ```
 *
 * Hand `t.db` to the code under test. Its `t.db.transaction()` is a savepoint, so it commits and
 * rolls back as it does in production; but nothing is ever committed, so `afterCommit()` callbacks
 * do not run. On PGlite and SQLite, which are one connection, a call on `db` itself waits until the
 * test is over. A driver without interactive transactions is refused.
 *
 * @experimental
 */
export async function testTransaction<S extends AnySchema, D extends SQLDialect>(
  db: Sumak<S, D>,
): Promise<TestTransaction<S, D>> {
  const trx = await db.startTransaction()
  const rollback = () => trx[Symbol.asyncDispose]()
  return { db: trx, rollback, [Symbol.asyncDispose]: rollback }
}
