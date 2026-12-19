import type { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import type { QueryEvent } from "../../src/driver/types.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite

beforeAll(async () => {
  pg = await sharedPglite()
})

afterAll(async () => {
  await pg?.close()
})

describe("applyMigration — advisory lock", () => {
  it("PG: takes pg_advisory_xact_lock inside the transaction and sends no unlock", async () => {
    const events: QueryEvent[] = []
    const driver = pgliteDriver(pg)
    const db = sumak({
      dialect: pgDialect(),
      driver,
      schema: defineSchema({
        tables: {
          ml_t: { id: serial().primaryKey(), name: text().notNull() },
        },
      }),
      onQuery: (e) => events.push(e),
    })

    await applyMigration(db, {}, { ml_t: { id: serial().primaryKey(), name: text().notNull() } })

    const sqls = events.filter((e) => e.phase === "start").map((e) => e.sql)
    expect(sqls.slice(0, 2)).toEqual([
      "BEGIN",
      "SELECT pg_advisory_xact_lock(hashtext('sumak-migrate'))",
    ])
    expect(sqls.some((s) => /pg_advisory_unlock/.test(s))).toBe(false)
  })

  it.each([true, false])(
    "PG: concurrent runs serialise and leave no lock behind, transaction: %s",
    async (transaction) => {
      const sent: string[] = []
      const db = sumak({
        dialect: pgDialect(),
        driver: pgliteDriver(pg),
        schema: defineSchema({ tables: {} }),
        onQuery: (e) => {
          if (e.phase === "start" && e.kind === "execute") sent.push(e.sql)
        },
      })
      const suffix = transaction ? "tx" : "session"
      const run = (name: string) =>
        applyMigration(db, {}, { [name]: { id: serial().primaryKey() } }, { transaction })
      const results = await Promise.all([run(`ml_a_${suffix}`), run(`ml_b_${suffix}`)])
      expect(results.map((r) => r.applied)).toEqual([1, 1])

      const steps = sent.map((s) => /unlock|lock|ml_[ab]/.exec(s)?.[0])
      expect(steps).toEqual(
        transaction
          ? ["lock", "ml_a", "lock", "ml_b"]
          : ["lock", "ml_a", "unlock", "lock", "ml_b", "unlock"],
      )
      const held = await pg.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory'")
      expect(held.rows).toEqual([])
    },
  )

  it("lock: false skips the advisory primitive entirely", async () => {
    const events: QueryEvent[] = []
    const driver = pgliteDriver(pg)
    const db = sumak({
      dialect: pgDialect(),
      driver,
      schema: defineSchema({
        tables: {
          ml_nolock: { id: serial().primaryKey() },
        },
      }),
      onQuery: (e) => events.push(e),
    })

    await applyMigration(db, {}, { ml_nolock: { id: serial().primaryKey() } }, { lock: false })

    const sqls = events.filter((e) => e.phase === "start").map((e) => e.sql)
    expect(sqls.some((s) => /pg_advisory/.test(s))).toBe(false)
  })

  it("SQLite: no lock SQL emitted — SQLite uses engine-level file lock", async () => {
    // Use a pg-shaped test driver but configure sumak with the
    // sqlite dialect so the runner picks the sqlite branch. No
    // actual queries fire through the driver beyond the DDL itself.
    const { sqliteDialect } = await import("../../src/dialect/sqlite.ts")
    const events: QueryEvent[] = []
    const driver = pgliteDriver(pg)
    const db = sumak({
      dialect: sqliteDialect(),
      driver,
      schema: defineSchema({
        tables: {
          ml_sqlite: { id: serial().primaryKey() },
        },
      }),
      onQuery: (e) => events.push(e),
    })
    // Expect the CREATE TABLE to fire but no lock SQL.
    try {
      await applyMigration(
        db,
        {},
        { ml_sqlite: { id: serial().primaryKey() } },
        { transaction: false },
      )
    } catch {
      // pglite parses sqlite dialect's DDL as PG SQL — the CREATE
      // itself may or may not execute cleanly. What we're asserting
      // is only the lock-sql absence, which holds either way.
    }
    const sqls = events.filter((e) => e.phase === "start").map((e) => e.sql)
    expect(sqls.some((s) => /GET_LOCK|pg_advisory|sp_getapplock/.test(s))).toBe(false)
  })
})
