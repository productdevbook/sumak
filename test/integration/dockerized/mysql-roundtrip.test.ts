import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"

import type { Driver } from "../../../src/driver/types.ts"
import { introspectMysql } from "../../../src/introspect/mysql.ts"
import { readLiveSchema } from "../../../src/migrate/live.ts"
import { applyMigration, planMigration } from "../../../src/migrate/runner.ts"
import { integer, serial, text, varchar } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { defineTable } from "../../../src/schema/table.ts"
import { sumak } from "../../../src/sumak.ts"
import { liveMysqlDialect, livePorts } from "../../helpers/live-server.ts"

// Real-MySQL roundtrip. Skipped unless INTEGRATION_DB=1 is set,
// because it needs the docker-compose MySQL running. Spin up with:
//
//   docker compose -f test/integration/dockerized/docker-compose.yml up -d
//
// The suite exercises:
//   - DDL applied through sumak's migration runner
//   - constraints round-trip via `introspectMysql`
//   - basic SELECT/INSERT against the actual server (catches cases
//     where mock drivers were too forgiving)

const enabled =
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
    ?.INTEGRATION_DB === "1"

let driver: Driver
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let pool: any

beforeAll(async () => {
  if (!enabled) return
  // Dynamic import so the absence of mysql2 doesn't fail `bun run test`.
  const mysql2 = (await import("mysql2/promise" as string).catch(() => null)) as {
    createPool: (cfg: unknown) => unknown
  } | null
  if (!mysql2) {
    throw new Error("mysql2 is not installed. Run `bun add -d mysql2` to enable integration tests.")
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pool = mysql2.createPool({
    host: "127.0.0.1",
    port: livePorts.mysql,
    user: "root",
    password: "sumak",
    database: "sumak_test",
    allowPublicKeyRetrieval: true,
    connectionLimit: 2,
  }) as any
  const { mysql2Driver } = await import("../../../src/drivers/mysql2.ts")
  driver = mysql2Driver(pool)
})

afterAll(async () => {
  if (!enabled) return
  await pool?.end?.()
})

const dropAll = async (): Promise<void> => {
  for (const table of [
    "it_mysql_keys_posts",
    "it_mysql_keys_users",
    "it_mysql_posts",
    "it_mysql_users",
  ]) {
    await driver.execute(`DROP TABLE IF EXISTS ${table}`, [])
  }
}

describe.skipIf(!enabled)("mysql — real server roundtrip", () => {
  beforeEach(async () => {
    await dropAll()
  })
  afterEach(async () => {
    await dropAll()
  })

  it("applies DDL, introspects it back, runs a SELECT", async () => {
    const tables = {
      it_mysql_users: defineTable(
        "it_mysql_users",
        {
          id: serial().primaryKey(),
          email: varchar(100).notNull().unique(),
          name: text().notNull(),
        },
        {},
      ),
      it_mysql_posts: defineTable(
        "it_mysql_posts",
        {
          id: serial().primaryKey(),
          authorId: integer().notNull(),
          reviewerId: integer().references("it_mysql_users", "id"),
          title: text().notNull(),
        },
        {
          constraints: {
            foreignKeys: [
              {
                name: "it_mysql_posts_author",
                columns: ["authorId"],
                references: { table: "it_mysql_users", columns: ["id"] },
              },
            ],
          },
        },
      ),
    }
    const db = sumak({ dialect: liveMysqlDialect(), driver, schema: defineSchema({ tables }) })

    // Clean slate — drop any leftover tables from a previous failed run.
    await driver.execute("DROP TABLE IF EXISTS it_mysql_posts", [])
    await driver.execute("DROP TABLE IF EXISTS it_mysql_users", [])

    await applyMigration(db, {}, tables, { transaction: false })

    const introspected = await introspectMysql(driver, { database: "sumak_test" })
    const usersTable = introspected.tables.find((t) => t.name === "it_mysql_users")
    expect(usersTable).toBeDefined()
    expect(usersTable?.columns.find((c) => c.name === "email")?.isUnique).toBe(true)

    const postsTable = introspected.tables.find((t) => t.name === "it_mysql_posts")
    const fk = postsTable?.columns.find((c) => c.name === "authorId")?.references
    expect(fk?.table).toBe("it_mysql_users")
    expect(fk?.column).toBe("id")
    expect(postsTable?.columns.find((c) => c.name === "reviewerId")?.references?.table).toBe(
      "it_mysql_users",
    )

    await db
      .insertInto("it_mysql_users")
      .values({ id: 1, email: "ada@x.io", name: "Ada" } as never)
      .exec()

    const [row] = await db
      .selectFrom("it_mysql_users")
      .select("id", "email", "name")
      .where(({ it_mysql_users }) => it_mysql_users.id.eq(1))
      .many()
    expect(row?.email).toBe("ada@x.io")

    for (const bad of [
      "INSERT INTO it_mysql_posts (authorId, reviewerId, title) VALUES (1, 999, 'x')",
      "INSERT INTO it_mysql_posts (authorId, reviewerId, title) VALUES (999, 1, 'x')",
    ]) {
      await expect(driver.execute(bad, [])).rejects.toThrow(/foreign key constraint fails/i)
    }
    await driver.execute(
      "INSERT INTO it_mysql_posts (authorId, reviewerId, title) VALUES (1, 1, 'x')",
      [],
    )

    const live = await readLiveSchema(db, defineSchema({ tables }))
    expect(live.warnings).toEqual([])
    expect(live.removals).toEqual([])
    expect(planMigration(db, live.before, defineSchema({ tables })).steps).toEqual([])

    await driver.execute("DROP TABLE it_mysql_posts", [])
    await driver.execute("DROP TABLE it_mysql_users", [])
  })

  const drop = async (): Promise<void> => {
    await driver.execute("DROP TABLE IF EXISTS it_mysql_keys_posts", [])
    await driver.execute("DROP TABLE IF EXISTS it_mysql_keys_users", [])
  }

  const keysBase = {
    it_mysql_keys_users: { id: serial().primaryKey(), email: varchar(50) },
    it_mysql_keys_posts: { id: serial().primaryKey(), authorId: integer(), age: integer() },
  }
  const keys = {
    it_mysql_keys_users: { id: serial().primaryKey(), email: varchar(50).unique() },
    it_mysql_keys_posts: {
      id: serial().primaryKey(),
      authorId: integer().references("it_mysql_keys_users", "id"),
      age: integer().check("age >= 0"),
    },
  }

  it("adds unique, references and check to existing columns, enforces them, and plans no changes", async () => {
    const db = sumak({
      dialect: liveMysqlDialect(),
      driver,
      schema: defineSchema({ tables: keys }),
    })
    await drop()
    await applyMigration(db, {}, keysBase, { transaction: false })
    await driver.execute("INSERT INTO it_mysql_keys_users (email) VALUES ('a@x.io')", [])

    const schema = defineSchema({ tables: keys })
    const live = await readLiveSchema(db, schema)
    expect(live.warnings).toEqual([])
    const plan = planMigration(db, live.before, schema)
    expect(plan.steps.map((s) => s.sql)).toEqual([
      "ALTER TABLE `it_mysql_keys_users` ADD CONSTRAINT `it_mysql_keys_users_email_key` UNIQUE (`email`)",
      "ALTER TABLE `it_mysql_keys_posts` ADD CONSTRAINT `it_mysql_keys_posts_age_check` CHECK (age >= 0)",
      "ALTER TABLE `it_mysql_keys_posts` ADD CONSTRAINT `it_mysql_keys_posts_authorId_fkey` FOREIGN KEY (`authorId`) REFERENCES `it_mysql_keys_users` (`id`)",
    ])
    await applyMigration(db, live.before, schema, { transaction: false })

    await expect(
      driver.execute("INSERT INTO it_mysql_keys_users (email) VALUES ('a@x.io')", []),
    ).rejects.toThrow(/duplicate entry/i)
    await expect(
      driver.execute("INSERT INTO it_mysql_keys_posts (authorId) VALUES (999)", []),
    ).rejects.toThrow(/foreign key constraint fails/i)
    await expect(
      driver.execute("INSERT INTO it_mysql_keys_posts (authorId, age) VALUES (1, -1)", []),
    ).rejects.toThrow(/check constraint/i)
    await driver.execute("INSERT INTO it_mysql_keys_posts (authorId, age) VALUES (1, 1)", [])

    const again = await readLiveSchema(db, schema)
    expect(again.warnings).toEqual([])
    expect(again.removals).toEqual([])
    expect(planMigration(db, again.before, schema).steps).toEqual([])

    await drop()
  })

  it("keeps the name a column gives its check", async () => {
    const schema = defineSchema({
      tables: {
        ...keysBase,
        it_mysql_keys_posts: {
          ...keysBase.it_mysql_keys_posts,
          age: integer().check("age >= 0", { name: "it_mysql_ck_age" }),
        },
      },
    })
    const db = sumak({ dialect: liveMysqlDialect(), driver, schema })
    await drop()
    await applyMigration(db, {}, schema, { transaction: false })
    await expect(
      driver.execute("INSERT INTO it_mysql_keys_posts (age) VALUES (-1)", []),
    ).rejects.toThrow(/it_mysql_ck_age/)
    const live = await readLiveSchema(db, schema)
    expect(live.warnings).toEqual([])
    expect(live.removals).toEqual([])
    expect(planMigration(db, live.before, schema).steps).toEqual([])
    await drop()
  })

  it("drops them again when the schema no longer declares them", async () => {
    const db = sumak({
      dialect: liveMysqlDialect(),
      driver,
      schema: defineSchema({ tables: keysBase }),
    })
    await drop()
    await applyMigration(db, {}, keys, { transaction: false })
    await expect(
      driver.execute("INSERT INTO it_mysql_keys_posts (authorId) VALUES (999)", []),
    ).rejects.toThrow(/foreign key constraint fails/i)

    await applyMigration(db, keys, keysBase, { allowDestructive: true, transaction: false })
    await driver.execute("INSERT INTO it_mysql_keys_posts (authorId, age) VALUES (999, -1)", [])
    await driver.execute("INSERT INTO it_mysql_keys_users (email) VALUES ('a@x.io')", [])
    await driver.execute("INSERT INTO it_mysql_keys_users (email) VALUES ('a@x.io')", [])
    await drop()
  })

  it("adds a column with a reference as a real foreign key", async () => {
    const withColumn = {
      ...keysBase,
      it_mysql_keys_posts: {
        ...keysBase.it_mysql_keys_posts,
        editorId: integer().references("it_mysql_keys_users", "id"),
      },
    }
    const db = sumak({
      dialect: liveMysqlDialect(),
      driver,
      schema: defineSchema({ tables: withColumn }),
    })
    await drop()
    await applyMigration(db, {}, keysBase, { transaction: false })
    await applyMigration(db, keysBase, withColumn, { transaction: false })
    await expect(
      driver.execute("INSERT INTO it_mysql_keys_posts (editorId) VALUES (999)", []),
    ).rejects.toThrow(/foreign key constraint fails/i)
    await drop()
  })

  describe("a database created by 0.2.x", () => {
    const legacy = async (withForeignKey: boolean): Promise<void> => {
      await drop()
      await driver.execute(
        "CREATE TABLE it_mysql_keys_users (id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY, email varchar(50))",
        [],
      )
      await driver.execute(
        `CREATE TABLE it_mysql_keys_posts (id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY, authorId ${withForeignKey ? "bigint unsigned" : "int"}, age int${withForeignKey ? ", CONSTRAINT legacy_author FOREIGN KEY (authorId) REFERENCES it_mysql_keys_users (id)" : ""})`,
        [],
      )
      await driver.execute("INSERT INTO it_mysql_keys_users (email) VALUES ('a@x.io')", [])
    }

    it("plans the change of the id to int, applies it without losing the row, and plans no changes", async () => {
      const tables = {
        it_mysql_keys_users: { id: serial().primaryKey(), email: varchar(50) },
        it_mysql_keys_posts: {
          id: serial().primaryKey(),
          authorId: integer().references("it_mysql_keys_users", "id"),
          age: integer(),
        },
      }
      const db = sumak({ dialect: liveMysqlDialect(), driver, schema: defineSchema({ tables }) })
      const schema = defineSchema({ tables })
      await legacy(false)

      const live = await readLiveSchema(db, schema)
      const plan = planMigration(db, live.before, schema)
      expect(plan.steps.map((s) => s.sql)).toEqual([
        "ALTER TABLE `it_mysql_keys_users` MODIFY COLUMN `id` int AUTO_INCREMENT NOT NULL",
        "ALTER TABLE `it_mysql_keys_posts` MODIFY COLUMN `id` int AUTO_INCREMENT NOT NULL",
        "ALTER TABLE `it_mysql_keys_posts` ADD CONSTRAINT `it_mysql_keys_posts_authorId_fkey` FOREIGN KEY (`authorId`) REFERENCES `it_mysql_keys_users` (`id`)",
      ])
      await applyMigration(db, live.before, schema, { transaction: false })

      const rows = await driver.query("SELECT id, email FROM it_mysql_keys_users", [])
      expect(rows).toEqual([{ id: 1, email: "a@x.io" }])
      const after = await readLiveSchema(db, schema)
      expect(planMigration(db, after.before, schema).steps).toEqual([])
      await drop()
    })

    it("takes the foreign key off and puts it back when both columns change", async () => {
      const tables = {
        it_mysql_keys_users: { id: serial().primaryKey(), email: varchar(50) },
        it_mysql_keys_posts: {
          id: serial().primaryKey(),
          authorId: integer().references("it_mysql_keys_users", "id"),
          age: integer(),
        },
      }
      const db = sumak({ dialect: liveMysqlDialect(), driver, schema: defineSchema({ tables }) })
      const schema = defineSchema({ tables })
      await legacy(true)

      const live = await readLiveSchema(db, schema)
      await applyMigration(db, live.before, schema, { allowDestructive: true })
      const after = await readLiveSchema(db, schema)
      expect(planMigration(db, after.before, schema).steps).toEqual([])
      await drop()
    })
  })
})
