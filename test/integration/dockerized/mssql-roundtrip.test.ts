import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"

import type { Driver } from "../../../src/driver/types.ts"
import { introspectMssql } from "../../../src/introspect/mssql.ts"
import { readLiveSchema } from "../../../src/migrate/live.ts"
import { applyMigration, planMigration } from "../../../src/migrate/runner.ts"
import {
  bigint,
  integer,
  numeric,
  serial,
  text,
  timestamp,
  varchar,
} from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { defineTable } from "../../../src/schema/table.ts"
import { sumak } from "../../../src/sumak.ts"
import { liveMssqlDialect, livePorts } from "../../helpers/live-server.ts"

// Real-MSSQL roundtrip. Skipped unless INTEGRATION_DB=1 is set.
// Start with:
//
//   docker compose -f test/integration/dockerized/docker-compose.yml up -d
//
// MSSQL's 2022 image has a known ~30s boot time — the suite waits
// for the healthcheck before running, but be patient on the first
// `docker compose up`.

const enabled =
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
    ?.INTEGRATION_DB === "1"

let driver: Driver
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let pool: any

beforeAll(async () => {
  if (!enabled) return
  const mssql = (await import("mssql" as string).catch(() => null)) as {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ConnectionPool: new (cfg: unknown) => any
  } | null
  if (!mssql) {
    throw new Error("mssql is not installed. Run `bun add -d mssql` to enable integration tests.")
  }
  pool = new mssql.ConnectionPool({
    server: "127.0.0.1",
    port: livePorts.mssql,
    user: "SA",
    password: "SumakTest1!",
    database: "master",
    options: { trustServerCertificate: true, encrypt: false },
  })
  await pool.connect()
  const { mssqlDriver } = await import("../../../src/drivers/mssql.ts")
  const types = (mssql as unknown as { default?: unknown }).default ?? mssql
  driver = mssqlDriver(pool, { types: types as never })
})

afterAll(async () => {
  if (!enabled) return
  await pool?.close?.()
})

const dropAll = async (): Promise<void> => {
  for (const table of [
    "it_mssql_keys_posts",
    "it_mssql_keys_users",
    "it_mssql_posts",
    "it_mssql_users",
    "it_mssql_typed",
  ]) {
    await driver.execute(`IF OBJECT_ID('${table}', 'U') IS NOT NULL DROP TABLE ${table}`, [])
  }
}

describe.skipIf(!enabled)("mssql — real server roundtrip", () => {
  beforeEach(async () => {
    await dropAll()
  })
  afterEach(async () => {
    await dropAll()
  })

  it("applies DDL, introspects it back, runs a SELECT", async () => {
    const tables = {
      it_mssql_users: defineTable(
        "it_mssql_users",
        {
          id: serial().primaryKey(),
          email: varchar(100).notNull().unique(),
          name: text().notNull(),
        },
        {},
      ),
      it_mssql_posts: defineTable(
        "it_mssql_posts",
        {
          id: serial().primaryKey(),
          authorId: integer().notNull().references("it_mssql_users", "id"),
          title: text().notNull(),
        },
        {},
      ),
    }
    const db = sumak({ dialect: liveMssqlDialect(), driver, schema: defineSchema({ tables }) })

    // Clean slate. MSSQL's FK drop-order is finicky; explicit order
    // + IF EXISTS guard keeps reruns idempotent.
    await driver.execute(
      "IF OBJECT_ID('it_mssql_posts', 'U') IS NOT NULL DROP TABLE it_mssql_posts",
      [],
    )
    await driver.execute(
      "IF OBJECT_ID('it_mssql_users', 'U') IS NOT NULL DROP TABLE it_mssql_users",
      [],
    )

    await applyMigration(db, {}, tables, { transaction: false })

    const introspected = await introspectMssql(driver)
    const usersTable = introspected.tables.find((t) => t.name === "it_mssql_users")
    expect(usersTable).toBeDefined()
    expect(usersTable?.columns.find((c) => c.name === "email")?.isUnique).toBe(true)
    expect(usersTable?.columns.find((c) => c.name === "id")?.dataType).toBe("serial")

    const postsTable = introspected.tables.find((t) => t.name === "it_mssql_posts")
    const fk = postsTable?.columns.find((c) => c.name === "authorId")?.references
    expect(fk?.table).toBe("it_mssql_users")
    expect(fk?.column).toBe("id")

    await db
      .insertInto("it_mssql_users")
      .values({ email: "ada@x.io", name: "Ada" } as never)
      .exec()

    const [row] = await db
      .selectFrom("it_mssql_users")
      .select("id", "email", "name")
      .where(({ it_mssql_users }) => it_mssql_users.email.eq("ada@x.io"))
      .many()
    expect(row?.email).toBe("ada@x.io")
    expect(Number(row?.id)).toBe(1)

    await expect(
      driver.execute("INSERT INTO it_mssql_posts (authorId, title) VALUES (999, 'x')", []),
    ).rejects.toThrow(/FOREIGN KEY constraint/i)

    const live = await readLiveSchema(db, defineSchema({ tables }))
    expect(live.warnings).toEqual([])
    expect(live.removals).toEqual([])
    expect(planMigration(db, live.before, defineSchema({ tables })).steps).toEqual([])

    await driver.execute("DROP TABLE it_mssql_posts", [])
    await driver.execute("DROP TABLE it_mssql_users", [])
  })

  const keysBase = {
    it_mssql_keys_users: { id: serial().primaryKey(), email: varchar(50) },
    it_mssql_keys_posts: { id: serial().primaryKey(), authorId: integer(), age: integer() },
  }
  const keys = {
    it_mssql_keys_users: { id: serial().primaryKey(), email: varchar(50).unique() },
    it_mssql_keys_posts: {
      id: serial().primaryKey(),
      authorId: integer().references("it_mssql_keys_users", "id"),
      age: integer().check("age >= 0"),
    },
  }

  it("adds unique, references and check to existing columns, enforces them, and plans no changes", async () => {
    const db = sumak({
      dialect: liveMssqlDialect(),
      driver,
      schema: defineSchema({ tables: keys }),
    })
    await applyMigration(db, {}, keysBase, { transaction: false })
    await driver.execute("INSERT INTO it_mssql_keys_users (email) VALUES ('a@x.io')", [])

    const schema = defineSchema({ tables: keys })
    const live = await readLiveSchema(db, schema)
    expect(live.warnings).toEqual([])
    expect(planMigration(db, live.before, schema).steps.map((s) => s.sql)).toEqual([
      "ALTER TABLE [it_mssql_keys_users] ADD CONSTRAINT [it_mssql_keys_users_email_key] UNIQUE ([email])",
      "ALTER TABLE [it_mssql_keys_posts] ADD CONSTRAINT [it_mssql_keys_posts_age_check] CHECK (age >= 0)",
      "ALTER TABLE [it_mssql_keys_posts] ADD CONSTRAINT [it_mssql_keys_posts_authorId_fkey] FOREIGN KEY ([authorId]) REFERENCES [it_mssql_keys_users] ([id])",
    ])
    await applyMigration(db, live.before, schema, { transaction: false })

    await expect(
      driver.execute("INSERT INTO it_mssql_keys_users (email) VALUES ('a@x.io')", []),
    ).rejects.toThrow(/UNIQUE KEY constraint/i)
    await expect(
      driver.execute("INSERT INTO it_mssql_keys_posts (authorId) VALUES (999)", []),
    ).rejects.toThrow(/FOREIGN KEY constraint/i)
    await expect(
      driver.execute("INSERT INTO it_mssql_keys_posts (authorId, age) VALUES (1, -1)", []),
    ).rejects.toThrow(/CHECK constraint/i)
    await driver.execute("INSERT INTO it_mssql_keys_posts (authorId, age) VALUES (1, 1)", [])

    const again = await readLiveSchema(db, schema)
    expect(again.warnings).toEqual([])
    expect(again.removals).toEqual([])
    expect(planMigration(db, again.before, schema).steps).toEqual([])
  })

  it("keeps the name a column gives its check", async () => {
    const schema = defineSchema({
      tables: {
        ...keysBase,
        it_mssql_keys_posts: {
          ...keysBase.it_mssql_keys_posts,
          age: integer().check("age >= 0", { name: "it_mssql_ck_age" }),
        },
      },
    })
    const db = sumak({ dialect: liveMssqlDialect(), driver, schema })
    await applyMigration(db, {}, schema, { transaction: false })
    await expect(
      driver.execute("INSERT INTO it_mssql_keys_posts (age) VALUES (-1)", []),
    ).rejects.toThrow(/it_mssql_ck_age/)
    const live = await readLiveSchema(db, schema)
    expect(live.warnings).toEqual([])
    expect(live.removals).toEqual([])
    expect(planMigration(db, live.before, schema).steps).toEqual([])
  })

  it("drops them again when the schema no longer declares them", async () => {
    const db = sumak({
      dialect: liveMssqlDialect(),
      driver,
      schema: defineSchema({ tables: keysBase }),
    })
    await applyMigration(db, {}, keys, { transaction: false })
    await expect(
      driver.execute("INSERT INTO it_mssql_keys_posts (authorId) VALUES (999)", []),
    ).rejects.toThrow(/FOREIGN KEY constraint/i)

    await applyMigration(db, keys, keysBase, { allowDestructive: true, transaction: false })
    await driver.execute("INSERT INTO it_mssql_keys_posts (authorId, age) VALUES (999, -1)", [])
    await driver.execute("INSERT INTO it_mssql_keys_users (email) VALUES ('a@x.io')", [])
    await driver.execute("INSERT INTO it_mssql_keys_users (email) VALUES ('a@x.io')", [])
  })

  it("adds a column with a reference as a real foreign key", async () => {
    const withColumn = {
      ...keysBase,
      it_mssql_keys_posts: {
        ...keysBase.it_mssql_keys_posts,
        editorId: integer().references("it_mssql_keys_users", "id"),
      },
    }
    const db = sumak({
      dialect: liveMssqlDialect(),
      driver,
      schema: defineSchema({ tables: withColumn }),
    })
    await applyMigration(db, {}, keysBase, { transaction: false })
    await applyMigration(db, keysBase, withColumn, { transaction: false })
    await expect(
      driver.execute("INSERT INTO it_mssql_keys_posts (editorId) VALUES (999)", []),
    ).rejects.toThrow(/FOREIGN KEY constraint/i)
  })

  it("drops constraints a database created by 0.2.x holds under generated names, by those names", async () => {
    await driver.execute(
      "CREATE TABLE it_mssql_keys_users (id int IDENTITY(1,1) PRIMARY KEY NOT NULL, email nvarchar(50) UNIQUE)",
      [],
    )
    await driver.execute(
      "CREATE TABLE it_mssql_keys_posts (id int IDENTITY(1,1) PRIMARY KEY NOT NULL, authorId int REFERENCES it_mssql_keys_users(id), age int CHECK (age >= 0))",
      [],
    )
    const db = sumak({
      dialect: liveMssqlDialect(),
      driver,
      schema: defineSchema({ tables: keys }),
    })
    const schema = defineSchema({ tables: keys })
    const live = await readLiveSchema(db, schema)
    expect(live.warnings).toEqual([])
    expect(live.removals).toEqual([])
    expect(planMigration(db, live.before, schema).steps).toEqual([])

    const without = defineSchema({ tables: keysBase })
    const liveWithout = await readLiveSchema(db, without)
    const plan = planMigration(db, liveWithout.before, without, { allowDestructive: true })
    const sqls = plan.steps.map((s) => s.sql).join("; ")
    expect(sqls).toMatch(/DROP CONSTRAINT \[UQ__/)
    expect(sqls).toMatch(/DROP CONSTRAINT \[FK__/)
    expect(sqls).toMatch(/DROP CONSTRAINT \[CK__/)
    await applyMigration(db, liveWithout.before, without, {
      allowDestructive: true,
      transaction: false,
    })
    await driver.execute("INSERT INTO it_mssql_keys_posts (authorId, age) VALUES (999, -1)", [])
    const after = await readLiveSchema(db, without)
    expect(planMigration(db, after.before, without).steps).toEqual([])
  })

  it("binds a datetime2, a bigint and a decimal as their column types, losing none of them", async () => {
    const tables = {
      it_mssql_typed: defineTable(
        "it_mssql_typed",
        {
          id: serial().primaryKey(),
          label: varchar(40),
          at: timestamp(),
          big: bigint(),
          amount: numeric(10, 2),
        },
        {},
      ),
    }
    const db = sumak({ dialect: liveMssqlDialect(), driver, schema: defineSchema({ tables }) })
    await applyMigration(db, {}, tables, { transaction: false })

    const at = new Date("2024-03-10T12:34:56.129Z")
    await db
      .insertInto("it_mssql_typed")
      .values({ label: "ada", at, big: 9007199254740993n, amount: "12345678.90" })
      .exec()

    const rows = await db
      .selectFrom("it_mssql_typed")
      .select("label", "at", "big", "amount")
      .where(({ it_mssql_typed }) => it_mssql_typed.at.eq(at).and(it_mssql_typed.label.eq("ada")))
      .many()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.at?.toISOString()).toBe("2024-03-10T12:34:56.129Z")
    expect(rows[0]?.big).toBe(9007199254740993n)
    expect(rows[0]?.amount).toBe("12345678.90")

    const [stored] = await driver.query(
      "SELECT CONVERT(varchar(30), at, 126) AS at FROM it_mssql_typed",
      [],
    )
    expect(stored?.at).toBe("2024-03-10T12:34:56.1290000")
  })

  it("binds as many parameters as sumak allows, and the server refuses one more", async () => {
    const schema = defineSchema({ tables: { it_mssql_limit: { id: integer().primaryKey() } } })
    const run = (count: number, maxParameters?: number) => {
      const db = sumak({
        dialect: liveMssqlDialect(),
        driver,
        schema,
        ...(maxParameters === undefined ? {} : { maxParameters }),
      })
      return db
        .selectFrom("it_mssql_limit")
        .select("id")
        .where(({ it_mssql_limit }) =>
          it_mssql_limit.id.in(Array.from({ length: count }, (_, i) => i)),
        )
        .many()
    }
    await driver.execute("DROP TABLE IF EXISTS it_mssql_limit", [])
    await driver.execute("CREATE TABLE it_mssql_limit (id int PRIMARY KEY)", [])
    const { maxParameters } = liveMssqlDialect().capabilities
    expect(await run(maxParameters)).toEqual([])
    await expect(run(maxParameters + 1, maxParameters + 1)).rejects.toMatchObject({
      name: "DbError",
      cause: { message: expect.stringMatching(/too many parameters/) },
    })
    await driver.execute("DROP TABLE it_mssql_limit", [])
  })
})
