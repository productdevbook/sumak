import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import type { Driver } from "../../../src/driver/types.ts"
import { pgDriver } from "../../../src/drivers/pg.ts"
import { MigrationWouldFailError } from "../../../src/migrate/data-checks.ts"
import { readLiveSchema } from "../../../src/migrate/live.ts"
import {
  applyMigration,
  MigrationStepError,
  planMigration,
  runPlan,
} from "../../../src/migrate/runner.ts"
import type { MigrationOptions } from "../../../src/migrate/runner.ts"
import { integer, text } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { defineTable } from "../../../src/schema/table.ts"
import { sumak } from "../../../src/sumak.ts"
import { livePgDialect, livePorts } from "../../helpers/live-server.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"
const DATABASE = "sumak_safe_plans"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tables = Record<string, any>

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const open = async (database: string) => {
  const { default: pg } = (await import("pg" as string)) as {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    default: { Pool: new (cfg: unknown) => any }
  }
  return new pg.Pool({
    host: "127.0.0.1",
    port: livePorts.pg,
    user: "postgres",
    password: "sumak",
    database,
    max: 2,
  })
}

const users = (unique = false, indexed = true): Tables => ({
  users: defineTable(
    "users",
    { id: integer().primaryKey(), email: text() },
    {
      indexes: indexed ? [{ name: "users_email_idx", columns: ["email"], unique }] : [],
    },
  ),
})

describe.skipIf(!enabled)("safe plans on a live PostgreSQL server", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let pool: any
  let driver: Driver

  beforeAll(async () => {
    const admin = await open("postgres")
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`)
    await admin.query(`CREATE DATABASE ${DATABASE}`)
    await admin.end()
    pool = await open(DATABASE)
    driver = pgDriver(pool)
  })

  afterAll(async () => {
    await pool?.end()
  })

  beforeEach(async () => {
    await pool.query("DROP TABLE IF EXISTS posts, users, waiting_1, waiting_2")
    await pool.query("CREATE TABLE users (id integer PRIMARY KEY NOT NULL, email text)")
    await pool.query("INSERT INTO users SELECT i, 'u' || i FROM generate_series(1, 1000) i")
  })

  const connect = (on: Driver = driver) =>
    sumak({ dialect: livePgDialect(), driver: on, schema: defineSchema({ tables: {} }) })

  const push = async (tables: Tables, opts: MigrationOptions = {}) => {
    const db = connect()
    const live = await readLiveSchema(db, tables)
    const plan = planMigration(db, live.before, tables, { allowDestructive: true, ...opts })
    await runPlan(db, plan, opts)
    const after = await readLiveSchema(db, tables)
    expect(planMigration(db, after.before, tables, opts).steps).toEqual([])
    return { warnings: live.warnings, steps: plan.steps.map((s) => s.sql) }
  }

  const indexes = async () =>
    (
      await pool.query(
        "SELECT c.relname AS name, i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indrelid = 'users'::regclass AND NOT i.indisprimary",
      )
    ).rows

  it("builds and drops an index concurrently", async () => {
    const opts = { concurrentIndexes: true }
    expect((await push(users(), opts)).steps).toEqual([
      'CREATE INDEX CONCURRENTLY "users_email_idx" ON "users" ("email")',
    ])
    expect(await indexes()).toEqual([{ name: "users_email_idx", valid: true }])
    expect((await push(users(false, false), opts)).steps).toEqual([
      'DROP INDEX CONCURRENTLY IF EXISTS "users_email_idx"',
    ])
    expect(await indexes()).toEqual([])
  })

  it("rebuilds the INVALID index a failed build left, once the rows allow it", async () => {
    await pool.query("INSERT INTO users VALUES (2000, 'u1')")
    await expect(
      pool.query("CREATE UNIQUE INDEX CONCURRENTLY users_email_idx ON users (email)"),
    ).rejects.toThrow()
    expect(await indexes()).toEqual([{ name: "users_email_idx", valid: false }])

    const error = await push(users(true)).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MigrationWouldFailError)
    expect((error as MigrationWouldFailError).count).toBe(1)

    await pool.query("DELETE FROM users WHERE id = 2000")
    expect(await push(users(true))).toEqual({
      warnings: ['index "users_email_idx" is INVALID'],
      steps: [
        'DROP INDEX CONCURRENTLY IF EXISTS "users_email_idx"',
        'CREATE UNIQUE INDEX CONCURRENTLY "users_email_idx" ON "users" ("email")',
      ],
    })
    expect(await indexes()).toEqual([{ name: "users_email_idx", valid: true }])
  })

  it("a plan whose concurrent build fails names the invalid index", async () => {
    const racing: Driver = {
      ...driver,
      execute: async (sql, params, options) => {
        if (sql.startsWith("CREATE UNIQUE INDEX CONCURRENTLY")) {
          await pool.query("INSERT INTO users VALUES (2000, 'u1')")
        }
        return driver.execute(sql, params, options)
      },
    }
    const plan = planMigration(connect(), users(false, false), users(true), {
      concurrentIndexes: true,
    })
    const error = await runPlan(connect(racing), plan, { lock: false }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MigrationStepError)
    expect((error as MigrationStepError).invalidIndexes).toEqual(['"users_email_idx"'])
    expect((error as MigrationStepError).message).toContain(
      'DROP INDEX CONCURRENTLY "users_email_idx" before running again',
    )
  })

  it("a second run that waits for the lock does not deadlock a concurrent build", async () => {
    const others = [await open(DATABASE), await open(DATABASE)]
    const order: string[] = []
    const waiting: Promise<unknown>[] = []
    const startOthers = async (): Promise<void> => {
      others.forEach((other, i) => {
        const table = `waiting_${i + 1}`
        waiting.push(
          applyMigration(
            connect(pgDriver(other)),
            {},
            { [table]: { id: integer() } },
            { transaction: i === 0 },
          ).then(() => order.push(table)),
        )
      })
      await sleep(1000)
    }
    const building: Driver = {
      ...driver,
      pin: (fn, options) =>
        driver.pin!(
          (conn) =>
            fn({
              ...conn,
              async execute(statement, params, how) {
                if (!statement.startsWith("CREATE INDEX CONCURRENTLY")) {
                  return conn.execute(statement, params, how)
                }
                await startOthers()
                const result = await conn.execute(statement, params, how)
                order.push("index")
                return result
              },
            }),
          options,
        ),
    }
    try {
      await applyMigration(connect(building), users(false, false), users(), {
        concurrentIndexes: true,
      })
      expect(waiting).toHaveLength(2)
      await Promise.all(waiting)
      expect(order[0]).toBe("index")
      expect(await indexes()).toEqual([{ name: "users_email_idx", valid: true }])
    } finally {
      await Promise.allSettled(waiting)
      for (const other of others) await other.end()
    }
  })

  it("validates constraints and proves NOT NULL in steps of their own", async () => {
    await pool.query("CREATE TABLE posts (id integer PRIMARY KEY NOT NULL, user_id integer)")
    await pool.query("INSERT INTO posts VALUES (1, 1)")
    const { steps } = await push(
      {
        ...users(false, false),
        posts: {
          id: integer().primaryKey(),
          user_id: integer().notNull().references("users", "id"),
        },
      },
      { safe: true },
    )
    expect(steps).toEqual([
      'ALTER TABLE "posts" ADD CONSTRAINT "posts_user_id_not_null" CHECK (("user_id" IS NOT NULL)) NOT VALID',
      'ALTER TABLE "posts" ADD CONSTRAINT "posts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") NOT VALID',
      'ALTER TABLE "posts" VALIDATE CONSTRAINT "posts_user_id_not_null"',
      'ALTER TABLE "posts" VALIDATE CONSTRAINT "posts_user_id_fkey"',
      'ALTER TABLE "posts" ALTER COLUMN "user_id" SET NOT NULL',
      'ALTER TABLE "posts" DROP CONSTRAINT "posts_user_id_not_null"',
    ])
    const { rows } = await pool.query(
      "SELECT conname, convalidated FROM pg_constraint WHERE conrelid = 'posts'::regclass AND contype IN ('c', 'f')",
    )
    expect(rows).toEqual([{ conname: "posts_user_id_fkey", convalidated: true }])
  })
})
