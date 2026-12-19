import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import { multiTenant } from "../../../src/plugin/factories.ts"
import { integer, serial, varchar } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"
import { escapeLike } from "../../../src/utils/like.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"

type AnyDb = any

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    mu_users: {
      id: serial().primaryKey(),
      userName: varchar(50).notNull().unique(),
      orgId: integer(),
      loginCount: integer().notNull().defaultTo(0),
    },
    mu_staging: {
      id: serial().primaryKey(),
      userName: varchar(50).notNull(),
      orgId: integer(),
    },
    new: {
      id: serial().primaryKey(),
      userName: varchar(50).notNull().unique(),
      orgId: integer(),
    },
  },
})

let pool: any
let conn: any
let mariadb = false
let db: AnyDb
let tenant: AnyDb

const run = async (q: { sql: string; params: readonly unknown[] }) => {
  await conn.query(q.sql, [...q.params])
  const [warnings] = await conn.query("SHOW WARNINGS")
  return warnings as { Level: string; Code: number; Message: string }[]
}

const rows = async (table: string) => {
  const [found] = await conn.query(`SELECT user_name, org_id FROM \`${table}\` ORDER BY user_name`)
  return found as { user_name: string; org_id: number | null }[]
}

beforeAll(async () => {
  if (!enabled) return
  const mysql2 = (await import("mysql2/promise" as string)) as {
    createPool: (cfg: unknown) => any
  }
  pool = mysql2.createPool({
    host: "127.0.0.1",
    port: Number(env?.SUMAK_UPSERT_PORT ?? 3307),
    user: "root",
    password: "sumak",
    database: "sumak_test",
    allowPublicKeyRetrieval: true,
    connectionLimit: 2,
  })
  conn = await pool.getConnection()
  const [info] = await conn.query("SELECT VERSION() AS v")
  mariadb = /mariadb/i.test(info[0].v)
  const version = /^(\d+\.\d+)/.exec(info[0].v)![1]!
  const dialect = mysqlDialect(mariadb ? { flavor: "mariadb", version } : { version })
  db = sumak({ dialect, schema })
  tenant = sumak({
    dialect,
    schema,
    plugins: [multiTenant({ tables: ["mu_users"], column: "orgId", tenantId: () => 7 })],
  })
  for (const table of ["mu_users", "mu_staging", "new"]) {
    await conn.query(`DROP TABLE IF EXISTS \`${table}\``)
  }
  await conn.query(
    "CREATE TABLE mu_users (id INT AUTO_INCREMENT PRIMARY KEY, user_name VARCHAR(50) NOT NULL UNIQUE, org_id INT, login_count INT NOT NULL DEFAULT 0)",
  )
  await conn.query(
    "CREATE TABLE mu_staging (id INT AUTO_INCREMENT PRIMARY KEY, user_name VARCHAR(50) NOT NULL, org_id INT)",
  )
  await conn.query(
    "CREATE TABLE `new` (id INT AUTO_INCREMENT PRIMARY KEY, user_name VARCHAR(50) NOT NULL UNIQUE, org_id INT)",
  )
})

afterAll(async () => {
  if (!enabled) return
  for (const table of ["mu_users", "mu_staging", "new"]) {
    await conn.query(`DROP TABLE IF EXISTS \`${table}\``)
  }
  conn.release()
  await pool.end()
})

beforeEach(async () => {
  if (!enabled) return
  for (const table of ["mu_users", "mu_staging", "new"])
    await conn.query(`DELETE FROM \`${table}\``)
})

describe.skipIf(!enabled)("the upsert reads the new row", () => {
  it("prints the alias on MySQL and VALUES() on MariaDB", () => {
    const sql = db
      .insertInto("mu_users")
      .values({ userName: "a", orgId: 1 })
      .onConflict(["userName"])
      .doUpdate(({ excluded }: any) => ({ orgId: excluded.orgId }))
      .toSQL().sql as string
    expect(sql).toContain(
      mariadb
        ? "`org_id` = VALUES(`org_id`)"
        : "AS `new` ON DUPLICATE KEY UPDATE `org_id` = `new`.`org_id`",
    )
  })

  it("updates every conflicting row of a multi-row insert and inserts the others", async () => {
    await run(
      db
        .insertInto("mu_users")
        .values([
          { userName: "a", orgId: 1 },
          { userName: "b", orgId: 2 },
        ])
        .toSQL(),
    )
    const warnings = await run(
      db
        .insertInto("mu_users")
        .values([
          { userName: "a", orgId: 10 },
          { userName: "b", orgId: 20 },
          { userName: "c", orgId: 30 },
        ])
        .onConflict(["userName"])
        .doUpdate(({ excluded }: any) => ({ orgId: excluded.orgId }))
        .toSQL(),
    )
    expect(await rows("mu_users")).toEqual([
      { user_name: "a", org_id: 10 },
      { user_name: "b", org_id: 20 },
      { user_name: "c", org_id: 30 },
    ])
    expect(warnings).toEqual([])
  })

  it("mixes excluded with the stored row", async () => {
    await run(db.insertInto("mu_users").values({ userName: "a", orgId: 1, loginCount: 4 }).toSQL())
    await run(
      db
        .insertInto("mu_users")
        .values({ userName: "a", orgId: 9 })
        .onConflict(["userName"])
        .doUpdate(({ mu_users, excluded }: any) => ({
          orgId: excluded.orgId,
          loginCount: mu_users.loginCount.add(1),
        }))
        .toSQL(),
    )
    const [found] = await conn.query("SELECT org_id, login_count FROM mu_users")
    expect(found).toEqual([{ org_id: 9, login_count: 5 }])
  })

  it("works on a table called new", async () => {
    await run(db.insertInto("new").values({ userName: "a", orgId: 1 }).toSQL())
    await run(
      db
        .insertInto("new")
        .values({ userName: "a", orgId: 2 })
        .onConflict(["userName"])
        .doUpdate(({ excluded }: any) => ({ orgId: excluded.orgId }))
        .toSQL(),
    )
    expect(await rows("new")).toEqual([{ user_name: "a", org_id: 2 }])
  })

  it("INSERT ... SELECT reads the selected row, also from a UNION", async () => {
    await run(db.insertInto("mu_users").values({ userName: "a", orgId: 1 }).toSQL())
    await run(
      db
        .insertInto("mu_staging")
        .values([
          { userName: "a", orgId: 5 },
          { userName: "b", orgId: 6 },
        ])
        .toSQL(),
    )
    const warnings = await run(
      db
        .insertInto("mu_users")
        .fromSelect(["userName", "orgId"], db.selectFrom("mu_staging").select("userName", "orgId"))
        .onConflict(["userName"])
        .doUpdate(({ excluded }: any) => ({ orgId: excluded.orgId }))
        .toSQL(),
    )
    expect(await rows("mu_users")).toEqual([
      { user_name: "a", org_id: 5 },
      { user_name: "b", org_id: 6 },
    ])
    expect(warnings).toEqual([])

    const union = db
      .selectFrom("mu_staging")
      .select("userName", "orgId")
      .where(({ mu_staging }: any) => mu_staging.userName.eq("a"))
      .union(
        db
          .selectFrom("mu_staging")
          .select("userName", "orgId")
          .where(({ mu_staging }: any) => mu_staging.userName.eq("b")),
      )
    await run(
      db
        .insertInto("mu_users")
        .fromSelect(["userName", "orgId"], union)
        .onConflict(["userName"])
        .doUpdate(({ excluded }: any) => ({ orgId: excluded.orgId }))
        .toSQL(),
    )
    expect(await rows("mu_users")).toEqual([
      { user_name: "a", org_id: 5 },
      { user_name: "b", org_id: 6 },
    ])
  })

  it("keeps a row-scope plugin around the new row", async () => {
    await run(
      db
        .insertInto("mu_users")
        .values([
          { userName: "mine", orgId: 7 },
          { userName: "theirs", orgId: 8 },
        ])
        .toSQL(),
    )
    await run(
      tenant
        .insertInto("mu_users")
        .values({ userName: "mine", orgId: 7, loginCount: 3 })
        .onConflict(["userName"])
        .doUpdate(({ excluded }: any) => ({ loginCount: excluded.loginCount }))
        .toSQL(),
    )
    const [found] = await conn.query(
      "SELECT user_name, login_count FROM mu_users ORDER BY user_name",
    )
    expect(found).toEqual([
      { user_name: "mine", login_count: 3 },
      { user_name: "theirs", login_count: 0 },
    ])
  })

  it("DoNothing leaves the stored row", async () => {
    await run(db.insertInto("mu_users").values({ userName: "a", orgId: 1 }).toSQL())
    await run(
      db
        .insertInto("mu_users")
        .values({ userName: "a", orgId: 2 })
        .onConflict(["userName"])
        .doNothing()
        .toSQL(),
    )
    expect(await rows("mu_users")).toEqual([{ user_name: "a", org_id: 1 }])
  })

  it("a like with an escape matches the text literally", async () => {
    await run(
      db
        .insertInto("mu_users")
        .values([{ userName: "50%_off" }, { userName: "50xyoff" }, { userName: "a\\b" }])
        .toSQL(),
    )
    const pick = async (text: string, escape: string) => {
      const q = db
        .selectFrom("mu_users")
        .select("userName")
        .where(({ mu_users }: any) =>
          mu_users.userName.like(`${escapeLike(text, escape)}%`, { escape }),
        )
        .orderBy("userName")
        .toSQL()
      const [found] = await conn.query(q.sql, [...q.params])
      return (found as { userName: string }[]).map((r) => r.userName)
    }
    expect(await pick("50%_", "\\")).toEqual(["50%_off"])
    expect(await pick("50%_", "!")).toEqual(["50%_off"])
    expect(await pick("a\\b", "\\")).toEqual(["a\\b"])
  })
})
