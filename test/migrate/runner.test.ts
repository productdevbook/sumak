import { describe, expect, it } from "vitest"

import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import type { Driver } from "../../src/driver/types.ts"
import { DbError, SumakError } from "../../src/errors.ts"
import {
  applyMigration,
  MigrationRequiresDriverError,
  MigrationStepError,
  planMigration,
  runPlan,
} from "../../src/migrate/runner.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { serial, text } from "../../src/schema/index.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"
import { mockDriver } from "../helpers/driver.ts"

function recordingDriver(dialect: SQLDialect = "pg"): Driver & {
  calls: { kind: "query" | "execute"; sql: string; params: readonly unknown[] }[]
} {
  const calls: {
    kind: "query" | "execute"
    sql: string
    params: readonly unknown[]
  }[] = []
  return mockDriver(dialect, {
    calls,
    connection: "single",
    async query(sql, params) {
      calls.push({ kind: "query", sql, params })
      if (sql.includes("GET_LOCK")) return [{ code: 1 }]
      return sql.includes("pg_try_advisory") ? [{ locked: true }] : []
    },
    async execute(sql, params) {
      calls.push({ kind: "execute", sql, params })
      return { affected: 0 }
    },
  })
}

describe("planMigration", () => {
  it("returns compiled steps + nodes and a destructive-flag summary", () => {
    const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })
    const plan = planMigration(
      db,
      {},
      { users: { id: serial().primaryKey(), name: text().notNull() } },
    )
    expect(plan.steps).toHaveLength(1)
    expect(plan.steps[0]!.sql).toMatch(/CREATE TABLE/i)
    expect(plan.hasDestructiveSteps).toBe(false)
  })

  it("flags hasDestructiveSteps when allowed drops are in the plan", () => {
    const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })
    const plan = planMigration(
      db,
      { old_t: { id: serial().primaryKey() } },
      {},
      {
        allowDestructive: true,
      },
    )
    expect(plan.hasDestructiveSteps).toBe(true)
  })

  it("does NOT need a driver (planning is pure)", () => {
    const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })
    expect(() => planMigration(db, {}, { t: { id: serial().primaryKey() } })).not.toThrow()
  })
})

describe("applyMigration / runPlan", () => {
  it("executes each compiled step through driver.execute", async () => {
    const driver = recordingDriver()
    const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: {} }) })

    const result = await applyMigration(
      db,
      {},
      { users: { id: serial().primaryKey(), name: text().notNull() } },
    )
    expect(result.applied).toBe(1)
    expect(result.statements[0]).toMatch(/CREATE TABLE/)

    expect(driver.calls.map((c) => c.sql)).toEqual([
      "BEGIN",
      "SELECT pg_try_advisory_xact_lock(hashtext('sumak-migrate')) AS locked",
      result.statements[0],
      "COMMIT",
    ])
  })

  it("no-op migration reports applied:0", async () => {
    const driver = recordingDriver()
    const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: {} }) })
    const schema = { users: { id: serial().primaryKey() } }
    const result = await applyMigration(db, schema, schema)
    expect(result.applied).toBe(0)
    expect(driver.calls).toHaveLength(0) // no transaction fired for empty plan
  })

  it("transaction: false skips the BEGIN/COMMIT wrapping", async () => {
    const driver = recordingDriver()
    const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: {} }) })
    await applyMigration(db, {}, { users: { id: serial().primaryKey() } }, { transaction: false })
    const sqls = driver.calls.map((c) => c.sql.toUpperCase())
    expect(sqls.some((s) => s.includes("BEGIN"))).toBe(false)
    expect(sqls.some((s) => s.includes("CREATE TABLE"))).toBe(true)
  })

  it("throws MigrationRequiresDriverError when applying without a driver", async () => {
    const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })
    await expect(
      applyMigration(db, {}, { users: { id: serial().primaryKey() } }),
    ).rejects.toBeInstanceOf(MigrationRequiresDriverError)
  })

  it("rolls back on a mid-migration failure (transaction path)", async () => {
    // Driver that succeeds on BEGIN, fails on the first CREATE.
    const driver: Driver = mockDriver("pg", {
      connection: "single",
      async query() {
        return [{ locked: true }]
      },
      async execute(sql) {
        if (/^CREATE TABLE/i.test(sql.trim())) throw new Error("mock DDL fail")
        return { affected: 0 }
      },
    })
    const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: {} }) })
    const error = await applyMigration(db, {}, { users: { id: serial().primaryKey() } }).catch(
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(MigrationStepError)
    expect((error as MigrationStepError).cause).toBeInstanceOf(DbError)
    expect(error).toHaveProperty("cause.cause.message", "mock DDL fail")
  })

  describe("a failing step", () => {
    const after = {
      a: { id: serial().primaryKey() },
      b: { id: serial().primaryKey() },
      c: { id: serial().primaryKey() },
    }
    const failure = new Error("boom")

    function failingDriver(dialect: SQLDialect = "pg"): ReturnType<typeof recordingDriver> {
      const driver = recordingDriver(dialect)
      const execute = driver.execute.bind(driver)
      driver.execute = async (sql, params) => {
        if (sql.includes('"c"') || sql.includes("`c`")) throw failure
        return execute(sql, params)
      }
      return driver
    }

    it("on mysql sends no BEGIN or COMMIT and reports what stays applied", async () => {
      const driver = failingDriver("mysql")
      const db = sumak({ dialect: mysqlDialect(), driver, schema: defineSchema({ tables: {} }) })
      const error = (await applyMigration(db, {}, after).catch(
        (e: unknown) => e,
      )) as MigrationStepError
      expect(error).toBeInstanceOf(MigrationStepError)
      expect(error.index).toBe(2)
      expect(error.total).toBe(3)
      expect(error.transactional).toBe(false)
      expect(error.applied).toHaveLength(2)
      expect(error.sql).toMatch(/^CREATE TABLE/)
      expect(error.message).toBe(
        `step 3/3 failed: ${error.sql}; 2 earlier statements stay applied because mysql DDL is not transactional`,
      )
      expect(error.cause).toMatchObject({ name: "DbError", cause: failure })
      const sqls = driver.calls.map((c) => c.sql.toUpperCase())
      expect(sqls.some((s) => s.startsWith("BEGIN") || s.startsWith("COMMIT"))).toBe(false)
    })

    it("on mysql refuses transaction: true before anything runs", async () => {
      const driver = recordingDriver("mysql")
      const db = sumak({ dialect: mysqlDialect(), driver, schema: defineSchema({ tables: {} }) })
      const error = await applyMigration(db, {}, after, { transaction: true }).catch(
        (e: unknown) => e,
      )
      expect(error).toBeInstanceOf(SumakError)
      expect((error as Error).message).toBe(
        "MySQL commits each DDL statement on its own; a migration cannot run in one transaction there. Remove transaction: true.",
      )
      expect(driver.calls).toHaveLength(0)
    })

    it("on mysql defaults to no transaction and accepts transaction: false", async () => {
      for (const opts of [{}, { transaction: false }]) {
        const driver = recordingDriver("mysql")
        const db = sumak({ dialect: mysqlDialect(), driver, schema: defineSchema({ tables: {} }) })
        await applyMigration(db, {}, after, opts)
        const sqls = driver.calls.map((c) => c.sql.toUpperCase())
        expect(sqls.some((s) => s.startsWith("BEGIN") || s.startsWith("COMMIT"))).toBe(false)
      }
    })

    it("on pg reports a rollback and nothing applied", async () => {
      const driver = failingDriver()
      const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: {} }) })
      const error = (await applyMigration(db, {}, after).catch(
        (e: unknown) => e,
      )) as MigrationStepError
      expect(error).toBeInstanceOf(MigrationStepError)
      expect(error.transactional).toBe(true)
      expect(error.applied).toEqual([])
      expect(error.message).toBe(
        `step 3/3 failed: ${error.sql}; rolled back, nothing from this migration stays applied`,
      )
      expect(error.cause).toMatchObject({ name: "DbError", cause: failure })
    })

    it("on pg without a transaction lists the statements that stay applied", async () => {
      const db = sumak({
        dialect: pgDialect(),
        driver: failingDriver(),
        schema: defineSchema({ tables: {} }),
      })
      const error = (await applyMigration(db, {}, after, { transaction: false }).catch(
        (e: unknown) => e,
      )) as MigrationStepError
      expect(error.transactional).toBe(false)
      expect(error.applied).toHaveLength(2)
      expect(error.message).toContain(
        "2 earlier statements stay applied because the migration ran without a transaction",
      )
    })
  })

  it("runPlan re-executes an already-computed plan", async () => {
    const driver = recordingDriver()
    const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: {} }) })
    const plan = planMigration(db, {}, { users: { id: serial().primaryKey() } })

    const result = await runPlan(db, plan)
    expect(result.applied).toBe(1)
  })
})
