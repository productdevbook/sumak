import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { col, fn, lit, param, subquery } from "../../../src/ast/expression.ts"
import { createSelectNode } from "../../../src/ast/nodes.ts"
import type { ExpressionNode, InsertNode, SelectNode } from "../../../src/ast/nodes.ts"
import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import { audit, multiTenant } from "../../../src/plugin/factories.ts"
import { integer, serial, timestamp, varchar } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"
import { escapeLike } from "../../../src/utils/like.ts"
import { createInsertNode } from "../../helpers/nodes.ts"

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
      createdAt: timestamp(),
      updatedAt: timestamp(),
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
let tenantAudit: AnyDb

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
    allowPublicKeyRetrieval: true,
    connectionLimit: 1,
  })
  conn = await pool.getConnection()
  await conn.query("CREATE DATABASE IF NOT EXISTS sumak_upsert")
  await conn.query("USE sumak_upsert")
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
  tenantAudit = sumak({
    dialect,
    schema,
    plugins: [
      multiTenant({ tables: ["mu_users"], column: "orgId", tenantId: () => 7 }),
      audit({ tables: ["mu_users"], createdAt: "createdAt", updatedAt: "updatedAt" }),
    ],
  })
  for (const table of ["mu_users", "mu_staging", "new"]) {
    await conn.query(`DROP TABLE IF EXISTS \`${table}\``)
  }
  await conn.query(
    "CREATE TABLE mu_users (id INT AUTO_INCREMENT PRIMARY KEY, user_name VARCHAR(50) NOT NULL UNIQUE, org_id INT, login_count INT NOT NULL DEFAULT 0, created_at DATETIME NULL, updated_at DATETIME NULL)",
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

  it("an upsert through multiTenant and audit", async () => {
    await run(
      db
        .insertInto("mu_users")
        .values([
          { userName: "mine", orgId: 7 },
          { userName: "theirs", orgId: 8 },
        ])
        .toSQL(),
    )
    const warnings = await run(
      tenantAudit
        .insertInto("mu_users")
        .values([
          { userName: "mine", orgId: 7, loginCount: 4 },
          { userName: "theirs", orgId: 7, loginCount: 4 },
          { userName: "fresh", orgId: 7, loginCount: 2 },
        ])
        .onConflict(["userName"])
        .doUpdate(({ excluded }: any) => ({ loginCount: excluded.loginCount }))
        .toSQL(),
    )
    const [found] = await conn.query(
      "SELECT user_name, login_count, created_at IS NOT NULL AS stamped FROM mu_users ORDER BY user_name",
    )
    expect(found).toEqual([
      { user_name: "fresh", login_count: 2, stamped: 1 },
      { user_name: "mine", login_count: 4, stamped: 0 },
      { user_name: "theirs", login_count: 0, stamped: 0 },
    ])
    expect(warnings).toEqual([])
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

  describe("sources written as syntax trees", () => {
    const table = (name: string, alias?: string) => ({
      type: "table_ref" as const,
      name,
      ...(alias ? { alias } : {}),
    })
    const select = (over: Partial<SelectNode>): SelectNode => ({ ...createSelectNode(), ...over })
    const upsert = (over: Partial<InsertNode>, update?: ExpressionNode): InsertNode =>
      ({
        ...createInsertNode(table("mu_users")),
        columns: ["user_name", "org_id"],
        onDuplicateKeyUpdate: [{ column: "org_id", value: update ?? col("org_id", "excluded") }],
        ...over,
      }) as InsertNode
    const sum = fn("SUM", [col("org_id")], "s")
    const staging = table("mu_staging")

    beforeEach(async () => {
      await run(db.insertInto("mu_users").values({ userName: "a", orgId: 1 }).toSQL())
      await run(
        db
          .insertInto("mu_staging")
          .values([
            { userName: "a", orgId: 5 },
            { userName: "a", orgId: 6 },
            { userName: "b", orgId: 7 },
          ])
          .toSQL(),
      )
    })

    const go = async (node: InsertNode) => run(db.compile(node))

    it("ORDER BY, HAVING and GROUP BY name the source's own aliases", async () => {
      const grouped = {
        columns: [col("user_name"), sum],
        from: staging,
        groupBy: [col("user_name")],
      }
      await go(
        upsert({ source: select({ ...grouped, orderBy: [{ expr: col("s"), direction: "ASC" }] }) }),
      )
      expect(await rows("mu_users")).toEqual([
        { user_name: "a", org_id: 11 },
        { user_name: "b", org_id: 7 },
      ])

      await run(db.deleteFrom("mu_users").allRows().toSQL())
      await go(
        upsert({
          source: select({
            ...grouped,
            having: { type: "binary_op", op: ">", left: col("s"), right: lit(8) },
          }),
        }),
      )
      expect(await rows("mu_users")).toEqual([{ user_name: "a", org_id: 11 }])

      await run(db.deleteFrom("mu_users").allRows().toSQL())
      await go(
        upsert({
          source: select({
            columns: [{ ...col("user_name"), alias: "u" }, sum],
            from: staging,
            groupBy: [col("u")],
          }),
        }),
      )
      expect(await rows("mu_users")).toEqual([
        { user_name: "a", org_id: 11 },
        { user_name: "b", org_id: 7 },
      ])
    })

    it("SELECT * and an INSERT without a column list", async () => {
      await run(db.deleteFrom("mu_staging").allRows().toSQL())
      await run(
        db
          .insertInto("mu_staging")
          .values([
            { userName: "a", orgId: 5 },
            { userName: "b", orgId: 7 },
          ])
          .toSQL(),
      )
      await run(db.deleteFrom("mu_users").allRows().toSQL())
      const star = upsert({
        columns: ["id", "user_name", "org_id"],
        source: select({ columns: [{ type: "star" }], from: staging }),
      })
      await go(star)
      await conn.query("UPDATE mu_staging SET org_id = org_id + 100")
      await go(star)
      expect(await rows("mu_users")).toEqual([
        { user_name: "a", org_id: 105 },
        { user_name: "b", org_id: 107 },
      ])

      await conn.query("UPDATE mu_staging SET org_id = org_id + 100")
      await run(
        db.compile(
          upsert({
            columns: [],
            source: select({
              columns: [col("id"), col("user_name"), col("org_id"), lit(0), lit(null), lit(null)],
              from: staging,
            }),
          }),
        ),
      )
      expect(await rows("mu_users")).toEqual([
        { user_name: "a", org_id: 205 },
        { user_name: "b", org_id: 207 },
      ])
    })

    it("duplicate source column names", async () => {
      await go(
        upsert(
          {
            columns: ["user_name", "org_id", "login_count"],
            source: select({
              columns: [col("user_name", "s1"), col("org_id", "s1"), col("org_id", "s2")],
              from: table("mu_staging", "s1"),
              joins: [
                {
                  type: "join",
                  joinType: "INNER",
                  table: table("mu_staging", "s2"),
                  on: {
                    type: "binary_op",
                    op: "=",
                    left: col("id", "s1"),
                    right: col("id", "s2"),
                  },
                },
              ],
              where: { type: "binary_op", op: "=", left: col("user_name", "s1"), right: lit("b") },
            }),
          },
          col("login_count", "excluded"),
        ),
      )
      const [found] = await conn.query(
        "SELECT user_name, org_id, login_count FROM mu_users ORDER BY id",
      )
      expect(found).toEqual([
        { user_name: "a", org_id: 1, login_count: 0 },
        { user_name: "b", org_id: 7, login_count: 7 },
      ])
    })

    it("a CTE source and a LIMIT", async () => {
      await go(
        upsert({
          source: select({
            columns: [col("user_name"), col("org_id")],
            from: table("c"),
            ctes: [
              {
                name: "c",
                recursive: false,
                query: select({
                  columns: [col("user_name"), col("org_id")],
                  from: staging,
                }),
              },
            ],
            orderBy: [{ expr: col("org_id"), direction: "DESC" }],
            limit: lit(1),
          }),
        }),
      )
      expect(await rows("mu_users")).toEqual([
        { user_name: "a", org_id: 1 },
        { user_name: "b", org_id: 7 },
      ])
    })

    it("a set with a subquery that reads the stored row and excluded", async () => {
      const biggest = subquery(
        select({
          columns: [fn("MAX", [col("org_id", "s")])],
          from: table("mu_staging", "s"),
          where: {
            type: "binary_op",
            op: "=",
            left: col("user_name", "s"),
            right: col("user_name", "excluded"),
          },
        }),
      )
      const node = upsert(
        { values: [[param(0, "a"), param(0, 0)]] },
        { type: "binary_op", op: "+", left: col("org_id", "mu_users"), right: biggest },
      )
      if (mariadb) {
        // MariaDB reads VALUES() only directly in the update list, as it did before the row alias.
        await expect(go(node)).rejects.toThrow(/syntax/)
        return
      }
      await go(node)
      expect(await rows("mu_users")).toEqual([{ user_name: "a", org_id: 7 }])
    })
  })
})
