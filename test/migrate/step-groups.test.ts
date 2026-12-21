import { describe, expect, it } from "vitest"

import { compileDDL, ddl } from "../../src/ddl.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { MigrationStepError, runPlan } from "../../src/migrate/runner.ts"
import type { MigrationOptions, MigrationPlan, StepMode } from "../../src/migrate/runner.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { recordingPool } from "../helpers/recording-driver.ts"

const LOCK = "SELECT pg_try_advisory_lock(hashtext('sumak-migrate')) AS locked"
const UNLOCK = "SELECT pg_advisory_unlock(hashtext('sumak-migrate'))"
const TX_LOCK = "SELECT pg_try_advisory_xact_lock(hashtext('sumak-migrate')) AS locked"
const drop = (name: string) => `DROP TABLE "${name}"`
const names = ["a", "b", "c", "d", "e", "f", "g"]

function setup(modes: readonly StepMode[], failOn?: RegExp) {
  const { driver, log } = recordingPool(failOn)
  const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: {} }) })
  const nodes = modes.map((_, i) => ddl(db).dropTable(names[i]!).build())
  const plan: MigrationPlan = {
    nodes,
    steps: nodes.map((n) => compileDDL(db, n)),
    modes,
    hasDestructiveSteps: true,
  }
  return {
    log,
    run: (options: MigrationOptions = {}) => runPlan(db, plan, options),
    sql: () => log.map((l) => l.sql),
  }
}

describe("runPlan commits by the modes of the plan", () => {
  it("puts shared neighbours in one transaction, own in its own, none in no transaction", async () => {
    const t = setup(["shared", "shared", "none", "none", "own", "own", "shared"])
    const result = await t.run()
    expect(t.sql()).toEqual([
      LOCK,
      "BEGIN",
      drop("a"),
      drop("b"),
      "COMMIT",
      drop("c"),
      drop("d"),
      "BEGIN",
      drop("e"),
      "COMMIT",
      "BEGIN",
      drop("f"),
      "COMMIT",
      "BEGIN",
      drop("g"),
      "COMMIT",
      UNLOCK,
    ])
    expect(new Set(t.log.map((l) => l.conn)).size).toBe(1)
    expect(result).toEqual({ applied: 7, statements: names.map(drop) })
  })

  it("keeps the transaction lock when every step is shared", async () => {
    const t = setup(["shared", "shared"])
    await t.run()
    expect(t.sql()).toEqual(["BEGIN", TX_LOCK, drop("a"), drop("b"), "COMMIT"])
  })

  it("takes the session lock when the only group is none", async () => {
    const t = setup(["none"])
    await t.run()
    expect(t.sql()).toEqual([LOCK, drop("a"), UNLOCK])
  })

  it("sets search_path and lock_timeout per transaction, and for the session around none steps", async () => {
    const t = setup(["shared", "none"])
    await t.run({ searchPath: "app", ddlLockTimeoutMs: 1000 })
    expect(t.sql()).toEqual([
      LOCK,
      "BEGIN",
      "SELECT current_setting('lock_timeout') AS value",
      "SET LOCAL lock_timeout = '1000ms'",
      'SET LOCAL search_path TO "app"',
      drop("a"),
      "SET LOCAL lock_timeout = '7'",
      "COMMIT",
      "SELECT current_setting('lock_timeout') AS value",
      "SET lock_timeout = '1000ms'",
      'SET search_path TO "app"',
      drop("b"),
      "RESET search_path",
      "SET lock_timeout = '7'",
      UNLOCK,
    ])
  })

  it("runs every step without a transaction when transaction is false", async () => {
    const t = setup(["shared", "own"])
    await t.run({ transaction: false })
    expect(t.sql()).toEqual([LOCK, drop("a"), drop("b"), UNLOCK])
  })
})

describe("MigrationStepError.applied", () => {
  const failure = async (t: ReturnType<typeof setup>): Promise<MigrationStepError> => {
    const error = await t.run().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MigrationStepError)
    return error as MigrationStepError
  }

  it("lists the committed groups and not the transaction that failed", async () => {
    const t = setup(["shared", "none", "shared", "shared", "own"], /"d"/)
    const error = await failure(t)
    expect(error.index).toBe(3)
    expect(error.total).toBe(5)
    expect(error.transactional).toBe(true)
    expect(error.applied).toEqual([drop("a"), drop("b")])
    expect(t.sql().slice(-4)).toEqual([drop("c"), drop("d"), "ROLLBACK", UNLOCK])
  })

  it("lists the none steps that ran before the one that failed", async () => {
    const error = await failure(setup(["shared", "none", "none", "none"], /"d"/))
    expect(error.transactional).toBe(false)
    expect(error.applied).toEqual([drop("a"), drop("b"), drop("c")])
  })
})

describe("a mysql plan", () => {
  it("is one group of none steps under GET_LOCK", async () => {
    const { driver, log } = recordingPool(undefined, "mysql")
    const db = sumak({ dialect: mysqlDialect(), driver, schema: defineSchema({ tables: {} }) })
    const nodes = [ddl(db).dropTable("a").build(), ddl(db).dropTable("b").build()]
    const steps = nodes.map((n) => compileDDL(db, n))
    await runPlan(db, { nodes, steps, modes: ["none", "none"], hasDestructiveSteps: true })
    expect(log.map((l) => l.sql)).toEqual([
      "SELECT GET_LOCK('sumak-migrate', 30) AS code",
      "DROP TABLE `a`",
      "DROP TABLE `b`",
      "SELECT RELEASE_LOCK('sumak-migrate')",
    ])
  })
})
