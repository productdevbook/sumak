import { describe, expect, it } from "vitest"

import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Driver } from "../../src/driver/types.ts"
import { InvalidMigrationPlanError } from "../../src/errors.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"

const withValues = (values: [string, ...string[]]) =>
  defineSchema({ tables: { t: { id: integer().primaryKey(), s: text().oneOf(values) } } })

const driverAt = (version: string): { driver: Driver; ran: string[] } => {
  const ran: string[] = []
  const driver: Driver = mockDriver("sqlite", {
    connection: "single",
    async query(sql: string) {
      if (sql.includes("sqlite_version")) return [{ version }]
      return []
    },
    async execute(sql: string) {
      ran.push(sql)
      return { affected: 0 }
    },
  })
  return { driver, ran }
}

describe("ALTER TABLE ... ADD / DROP CONSTRAINT on SQLite", () => {
  it.each(["3.45.1", "3.52.9"])("is refused on %s before any statement runs", async (version) => {
    const { driver, ran } = driverAt(version)
    const next = withValues(["a", "b"])
    const db = sumak({ dialect: sqliteDialect({ version: "3.53" }), schema: next, driver })
    await expect(applyMigration(db, withValues(["a"]), next)).rejects.toThrow(
      InvalidMigrationPlanError,
    )
    expect(ran).toEqual([])
  })

  it.each(["3.53.0", "3.54.1", "3.100.0"])("runs on %s", async (version) => {
    const { driver, ran } = driverAt(version)
    const next = withValues(["a", "b"])
    const db = sumak({ dialect: sqliteDialect({ version: "3.53" }), schema: next, driver })
    await applyMigration(db, withValues(["a"]), next, { lock: false, transaction: false })
    expect(ran.some((s) => s.includes("ADD CONSTRAINT"))).toBe(true)
  })

  it("does not ask for the version when no constraint step is planned", async () => {
    const { driver, ran } = driverAt("3.10.0")
    const next = defineSchema({ tables: { t: { id: integer().primaryKey() } } })
    const db = sumak({ dialect: sqliteDialect(), schema: next, driver })
    await applyMigration(db, {}, next, { lock: false, transaction: false })
    expect(ran).toEqual(['CREATE TABLE "t" ("id" integer PRIMARY KEY NOT NULL)'])
  })
})
