import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { InvalidMigrationPlanError } from "../../../src/errors.ts"
import { readLiveSchema } from "../../../src/migrate/live.ts"
import { applyMigration, planMigration } from "../../../src/migrate/runner.ts"
import { bigint, integer } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const port = Number(env?.LIVE_COLUMNS_PORT ?? 0)
const enabled = env?.INTEGRATION_DB === "1" && port > 0
const flavor = env?.LIVE_COLUMNS_FLAVOR === "mariadb" ? "mariadb" : "mysql"
const database = "sumak_column_change"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let pool: any

const dialect = () =>
  mysqlDialect(flavor === "mariadb" ? { flavor: "mariadb", version: "10.11" } : {})

beforeAll(async () => {
  if (!enabled) return
  const mysql2 = (await import("mysql2/promise" as string)) as {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    createPool: (cfg: unknown) => any
  }
  const base = {
    host: "127.0.0.1",
    port,
    user: "root",
    password: "sumak",
    allowPublicKeyRetrieval: true,
  }
  const admin = mysql2.createPool({ ...base, connectionLimit: 1 })
  await admin.query(`DROP DATABASE IF EXISTS ${database}`)
  await admin.query(`CREATE DATABASE ${database}`)
  await admin.end()
  pool = mysql2.createPool({ ...base, database, connectionLimit: 2 })
})

afterAll(async () => {
  if (!enabled) return
  await pool.query(`DROP DATABASE IF EXISTS ${database}`)
  await pool.end()
})

const tables = (id: typeof integer | typeof bigint, ref = id) => ({
  users: { id: id().primaryKey() },
  posts: {
    id: integer().primaryKey(),
    user_id: ref().notNull().references("users", "id").onDelete("CASCADE").onUpdate("CASCADE"),
  },
})

describe.runIf(enabled)(`a column under a foreign key on a live ${flavor} server`, () => {
  beforeEach(async () => {
    await pool.query("DROP TABLE IF EXISTS posts")
    await pool.query("DROP TABLE IF EXISTS users")
    await pool.query("CREATE TABLE users (id int NOT NULL PRIMARY KEY)")
    await pool.query(
      "CREATE TABLE posts (id int NOT NULL PRIMARY KEY, user_id int NOT NULL, CONSTRAINT posts_author FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE ON UPDATE CASCADE)",
    )
    await pool.query("INSERT INTO users VALUES (1)")
    await pool.query("INSERT INTO posts VALUES (1, 1)")
  })

  it("changes int to bigint and keeps the key, its name and its actions", async () => {
    const schema = defineSchema({ tables: tables(bigint) })
    const db = sumak({ dialect: dialect(), driver: mysql2Driver(pool), schema })
    const live = await readLiveSchema(db, schema)
    const plan = planMigration(db, live.before, schema)
    expect(plan.steps.map((s) => s.sql)).toEqual([
      "ALTER TABLE `posts` DROP FOREIGN KEY `posts_author`",
      "ALTER TABLE `users` MODIFY COLUMN `id` bigint NOT NULL",
      "ALTER TABLE `posts` MODIFY COLUMN `user_id` bigint NOT NULL",
      "ALTER TABLE `posts` ADD CONSTRAINT `posts_author` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE",
    ])
    expect(plan.modes).toEqual(["none", "none", "none", "none"])
    await applyMigration(db, live.before, schema)

    const after = await readLiveSchema(db, schema)
    expect(planMigration(db, after.before, schema).steps).toEqual([])
    await pool.query("DELETE FROM users")
    expect((await pool.query("SELECT * FROM posts"))[0]).toEqual([])
  })

  it("the server refuses the change that sumak refuses", async () => {
    await expect(pool.query("ALTER TABLE users MODIFY COLUMN id bigint NOT NULL")).rejects.toThrow()
    const schema = defineSchema({ tables: tables(bigint, integer) })
    const db = sumak({ dialect: dialect(), driver: mysql2Driver(pool), schema })
    const live = await readLiveSchema(db, schema)
    const attempt = () => planMigration(db, live.before, schema)
    expect(attempt).toThrow(InvalidMigrationPlanError)
    expect(attempt).toThrow(/foreign key "posts_author".*"posts"\."user_id"/)
  })
})
