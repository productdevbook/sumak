import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { mssqlDialect } from "../../../src/dialect/mssql.ts"
import type { Driver } from "../../../src/driver/types.ts"
import { readLiveSchema } from "../../../src/migrate/live.ts"
import { applyMigration, planMigration } from "../../../src/migrate/runner.ts"
import { sql } from "../../../src/query/sql.ts"
import { bigint, integer, varchar } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { defineTable } from "../../../src/schema/table.ts"
import { sumak } from "../../../src/sumak.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"
const database = "sumak_column_change"

let driver: Driver
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let pool: any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let admin: any

beforeAll(async () => {
  if (!enabled) return
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mssql = (await import("mssql" as string)) as any
  const base = {
    server: "127.0.0.1",
    port: Number(env?.LIVE_MSSQL_PORT ?? 1434),
    user: "SA",
    password: "SumakTest1!",
    options: { trustServerCertificate: true, encrypt: false },
  }
  const Pool = (mssql.default ?? mssql).ConnectionPool
  admin = new Pool({ ...base, database: "master" })
  await admin.connect()
  await admin.request().query(`DROP DATABASE IF EXISTS ${database}; CREATE DATABASE ${database}`)
  pool = new Pool({ ...base, database })
  await pool.connect()
  const { mssqlDriver } = await import("../../../src/drivers/mssql.ts")
  driver = mssqlDriver(pool, { types: mssql.default ?? mssql })
})

afterAll(async () => {
  if (!enabled) return
  await pool.close()
  await admin.request().query(`DROP DATABASE IF EXISTS ${database}`)
  await admin.close()
})

const make = (type: typeof integer | typeof bigint, code = varchar(10)) =>
  defineSchema({
    tables: {
      users: defineTable(
        "users",
        {
          id: type().primaryKey(),
          n: type().notNull().defaultTo(5),
          code,
        },
        {
          constraints: {
            uniques: [{ name: "users_n_key", columns: ["n"] }],
            checks: [{ name: "users_n_min", expression: "n > 0" }],
          },
          indexes: [
            { name: "users_n_idx", columns: ["n", "code"] },
            { name: "users_code_idx", columns: ["code"] },
          ],
        },
      ),
      posts: {
        id: integer().primaryKey(),
        user_id: type().references("users", "id").onDelete("CASCADE"),
      },
    },
  })

const run = (text: string) => driver.query(text, [])

describe.runIf(enabled)(
  "a column that keys, indexes and a default use on a live SQL Server",
  () => {
    beforeEach(async () => {
      await driver.execute("DROP TABLE IF EXISTS posts", [])
      await driver.execute("DROP TABLE IF EXISTS users", [])
      const schema = make(integer)
      const db = sumak({ dialect: mssqlDialect(), driver, schema })
      await applyMigration(db, {}, schema)
      await driver.execute("INSERT INTO users (id, code) VALUES (1, 'a')", [])
      await driver.execute("INSERT INTO posts (id, user_id) VALUES (1, 1)", [])
    })

    const push = async (schema: ReturnType<typeof make>) => {
      const db = sumak({ dialect: mssqlDialect(), driver, schema })
      const live = await readLiveSchema(db, schema)
      const plan = planMigration(db, live.before, schema)
      await applyMigration(db, live.before, schema)
      const after = await readLiveSchema(db, schema)
      expect(planMigration(db, after.before, schema).steps).toEqual([])
      return plan
    }

    it("changes int to bigint and puts every object back", async () => {
      const plan = await push(make(bigint))
      expect(plan.hasDestructiveSteps).toBe(false)
      const steps = plan.steps.map((s) => s.sql)
      expect(steps).toContain("ALTER TABLE [users] ALTER COLUMN [id] bigint NOT NULL")
      expect(steps).toContain("ALTER TABLE [users] ALTER COLUMN [n] bigint NOT NULL")
      expect(steps).toContain("ALTER TABLE [posts] ALTER COLUMN [user_id] bigint NULL")
      expect(steps.some((s) => s.includes("users_code_idx"))).toBe(false)

      await driver.execute("INSERT INTO users (id) VALUES (3000000000)", []).catch(() => {})
      const names = await run(
        "SELECT name FROM sys.objects WHERE type IN ('F','PK','UQ','C') AND is_ms_shipped = 0 UNION SELECT name FROM sys.indexes WHERE name LIKE 'users_%_idx'",
      )
      const found = names.map((r) => String(r.name))
      for (const name of [
        "users_n_key",
        "users_n_min",
        "users_n_idx",
        "users_code_idx",
        "posts_user_id_fkey",
      ]) {
        expect(found).toContain(name)
      }
      await expect(driver.execute("INSERT INTO users (id, n) VALUES (9, -1)", [])).rejects.toThrow(
        /users_n_min/,
      )
      await driver.execute("DELETE FROM users WHERE id = 1", [])
      expect(await run("SELECT * FROM posts")).toEqual([])
      await driver.execute("INSERT INTO users (id) VALUES (10)", [])
      expect((await run("SELECT CAST(n AS int) AS n FROM users WHERE id = 10"))[0]).toEqual({
        n: 5,
      })
    })

    it("changes only the nullability of an indexed column", async () => {
      const plan = await push(make(integer, varchar(10).notNull() as never))
      expect(plan.steps.map((s) => s.sql)).toContain(
        "ALTER TABLE [users] ALTER COLUMN [code] nvarchar(10) NOT NULL",
      )
      await expect(driver.execute("INSERT INTO users (id, n) VALUES (4, 4)", [])).rejects.toThrow(
        /NULL/,
      )
    })

    it("renames a column that checks, a filtered index and a computed column use", async () => {
      const named = (code: string) =>
        defineSchema({
          tables: {
            renamed_t: defineTable(
              "renamed_t",
              {
                id: integer().primaryKey(),
                [code]: varchar(20).notNull().oneOf(["ab", "abc"]),
                size: integer().generatedAlwaysAs(sql.unsafe(`len(${code})`)),
              },
              {
                constraints: { checks: [{ name: "renamed_len", expression: `len(${code}) < 9` }] },
                indexes: [
                  { name: "renamed_some", columns: ["id"], where: sql.unsafe(`${code} <> 'ab'`) },
                  { name: "renamed_size", columns: ["size"] },
                ],
              } as never,
            ),
          },
        })
      await driver.execute("DROP TABLE IF EXISTS renamed_t", [])
      const first = named("first_code")
      await applyMigration(sumak({ dialect: mssqlDialect(), driver, schema: first }), {}, first)
      await driver.execute("INSERT INTO renamed_t (id, first_code) VALUES (1, 'ab')", [])

      // The second rename finds the names the first one gave.
      for (const [from, to] of [
        ["first_code", "code"],
        ["code", "last_code"],
      ] as const) {
        const schema = named(to)
        const db = sumak({ dialect: mssqlDialect(), driver, schema })
        const options = {
          exclude: ["users", "posts"],
          renames: { columns: { [`renamed_t.${from}`]: to } },
        }
        const live = await readLiveSchema(db, schema, options)
        const plan = planMigration(db, live.before, schema, { renames: options.renames })
        expect(plan.hasDestructiveSteps).toBe(false)
        await applyMigration(db, live.before, schema, { renames: options.renames })
        const after = await readLiveSchema(db, schema, { exclude: options.exclude })
        expect(planMigration(db, after.before, schema).steps).toEqual([])
      }

      expect(await run("SELECT last_code, size FROM renamed_t")).toEqual([
        { last_code: "ab", size: 2 },
      ])
      await expect(
        driver.execute("INSERT INTO renamed_t (id, last_code) VALUES (2, 'x')", []),
      ).rejects.toThrow(/renamed_t_last_code_check/)
      await driver.execute("DROP TABLE renamed_t", [])
    })
  },
)
