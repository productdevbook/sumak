import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { UnsupportedDialectFeatureError } from "../../../src/errors.ts"
import { readLiveSchema } from "../../../src/migrate/live.ts"
import { planMigration } from "../../../src/migrate/runner.ts"
import { values } from "../../../src/query/sources.ts"
import { sql } from "../../../src/query/sql.ts"
import {
  bigint,
  integer,
  json,
  serial,
  text,
  timestamp,
  varchar,
} from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { defineTable } from "../../../src/schema/table.ts"
import { sumak } from "../../../src/sumak.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"

type AnyDb = any

const tables = (extra: Record<string, never> = {}) => ({
  mdb_users: defineTable(
    "mdb_users",
    {
      id: serial().primaryKey(),
      email: varchar(100).notNull().unique(),
      displayName: varchar(60).name("display_name").defaultTo("anon"),
      settings: json().name("settings_json"),
      big: bigint({ mode: "bigint" }).defaultTo(5n),
      createdAt: timestamp()
        .name("created_at")
        .defaultTo(sql`CURRENT_TIMESTAMP`),
      bio: text().defaultTo("n/a"),
      role: text().oneOf(["admin", "user"]).defaultTo("user"),
      age: integer().check("age >= 0", { name: "ck_mdb_age" }),
      ...extra,
    },
    { indexes: [{ name: "ix_mdb_users_name", columns: ["displayName"] }] },
  ),
  mdb_posts: defineTable(
    "mdb_posts",
    {
      id: serial().primaryKey(),
      authorId: integer().name("author_id").notNull().references("mdb_users", "id"),
      title: varchar(80).notNull(),
    },
    { indexes: [{ name: "ix_mdb_posts_title", columns: ["title"], unique: true }] },
  ),
})

let pool: any
let version = "10.11"
let db: AnyDb

const schemaOf = (extra: Record<string, never> = {}) => defineSchema({ tables: tables(extra) })

const dropAll = async () => {
  const [found] = await pool.query(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'",
  )
  await pool.query("SET FOREIGN_KEY_CHECKS = 0")
  for (const row of found) await pool.query(`DROP TABLE IF EXISTS \`${row.name}\``)
  await pool.query("SET FOREIGN_KEY_CHECKS = 1")
}

const migrate = async (target: ReturnType<typeof schemaOf>) => {
  const live = await readLiveSchema(db, target)
  const plan = planMigration(db, live.before, target)
  for (const step of plan.steps) await pool.query(step.sql, step.params)
  return plan.steps.length
}

beforeAll(async () => {
  if (!enabled) return
  const mysql2 = (await import("mysql2/promise" as string)) as {
    createPool: (cfg: unknown) => any
  }
  pool = mysql2.createPool({
    host: "127.0.0.1",
    port: Number(env?.LIVE_MARIADB_PORT ?? 3308),
    user: "root",
    password: "sumak",
    database: "sumak_test",
    connectionLimit: 2,
  })
  const [rows] = await pool.query("SELECT VERSION() AS v")
  const found = /^(\d+\.\d+)/.exec(rows[0].v)
  version = found![1]!
  if (!/mariadb/i.test(rows[0].v)) throw new Error("the server is not MariaDB: " + rows[0].v)
  db = sumak({
    dialect: mysqlDialect({ flavor: "mariadb", version }),
    driver: mysql2Driver(pool),
    schema: schemaOf(),
  })
  await dropAll()
  await migrate(schemaOf())
})

afterAll(async () => {
  if (!enabled) return
  await dropAll()
  await pool.end()
})

describe.skipIf(!enabled)("MariaDB", () => {
  it("the dialect reports the server it runs on", () => {
    expect(db.dialect.flavor).toBe("mariadb")
    expect(db.dialect.engine).toBe("mariadb")
    expect(db.dialect.version.raw).toBe(version)
  })

  it("INSERT ... RETURNING comes back through .one() and .many()", async () => {
    const one = await db
      .insertInto("mdb_users")
      .values({ email: "a@x.io", displayName: "Ann" })
      .returning("id", "displayName")
      .one()
    expect(one).toEqual({ id: expect.any(Number), displayName: "Ann" })
    const many = await db
      .insertInto("mdb_users")
      .values([{ email: "b@x.io" }, { email: "c@x.io" }])
      .returning("email")
      .many()
    expect(many.map((r: { email: string }) => r.email).toSorted()).toEqual(["b@x.io", "c@x.io"])
  })

  it("DELETE ... RETURNING comes back through .many()", async () => {
    const gone = await db
      .deleteFrom("mdb_users")
      .where(({ mdb_users }: AnyDb) => mdb_users.email.eq("c@x.io"))
      .returning("email")
      .many()
    expect(gone).toEqual([{ email: "c@x.io" }])
  })

  it("UPDATE ... RETURNING runs where the server has it and is refused before", async () => {
    const update = () =>
      db
        .update("mdb_users")
        .set({ displayName: "Bea" })
        .where(({ mdb_users }: AnyDb) => mdb_users.email.eq("b@x.io"))
        .returning("displayName")
    if (db.dialect.supports("RETURNING_UPDATE")) {
      await expect(update().many()).resolves.toEqual([{ displayName: "Bea" }])
    } else {
      expect(() => update().toSQL()).toThrow(UnsupportedDialectFeatureError)
      expect(() => update().toSQL()).toThrow(/needs MariaDB 13\.0 or later/)
    }
  })

  it("FOR SHARE runs as LOCK IN SHARE MODE", async () => {
    const rows = await db.transaction(async (trx: AnyDb) =>
      trx
        .selectFrom("mdb_users")
        .select("email")
        .where(({ mdb_users }: AnyDb) => mdb_users.email.eq("a@x.io"))
        .lock({ mode: "share" })
        .many(),
    )
    expect(rows).toEqual([{ email: "a@x.io" }])
  })

  it("a VALUES table runs in the form of the server version", async () => {
    const rows = await db
      .selectFrom(
        values("v", [
          { a: 1, b: "x" },
          { a: 2, b: "y" },
        ]),
      )
      .select("a", "b")
      .many()
    expect(rows).toEqual([
      { a: 1, b: "x" },
      { a: 2, b: "y" },
    ])
  })

  it("an upsert updates the row it conflicts with", async () => {
    await db
      .insertInto("mdb_users")
      .values({ email: "a@x.io", displayName: "Ann again" })
      .onConflict(["email"])
      .doUpdate({ displayName: "Ann again" })
      .exec()
    const row = await db
      .selectFrom("mdb_users")
      .select("displayName")
      .where(({ mdb_users }: AnyDb) => mdb_users.email.eq("a@x.io"))
      .one()
    expect(row).toEqual({ displayName: "Ann again" })
  })

  it("a second plan against the live database has no steps", async () => {
    const live = await readLiveSchema(db, schemaOf())
    expect(planMigration(db, live.before, schemaOf()).steps).toHaveLength(0)
  })

  it("a changed schema is one plan and then none again", async () => {
    const changed = schemaOf({ nickname: varchar(30) as never })
    expect(await migrate(changed)).toBeGreaterThan(0)
    expect(await migrate(changed)).toBe(0)
  })

  it("what MariaDB does not have is refused before the server sees it", () => {
    expect(() =>
      db
        .selectFrom("mdb_users")
        .select(({ mdb_users }: AnyDb) => ({ j: mdb_users.email.cast("json") }))
        .toSQL(),
    ).toThrow(/CAST\(… AS JSON\) is not supported in mariadb/)
  })

  it("the server runs JSON_QUERY", async () => {
    const [row] = await pool.query("SELECT JSON_QUERY('{\"a\":[1]}', '$.a') AS q")
    expect(row[0].q).toEqual([1])
  })
})
