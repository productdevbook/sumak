import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidMigrationPlanError } from "../../src/errors.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { integer, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { blob } from "../../src/sqlite.ts"
import { sumak } from "../../src/sumak.ts"

type Dialect = Parameters<typeof sumak>[0]["dialect"]

const withValues = (values: [string, ...string[]]) =>
  defineSchema({
    casing: "snake_case",
    tables: { orders: { id: integer().primaryKey(), orderStatus: text().oneOf(values).notNull() } },
  })

const plan = (dialect: Dialect, before: unknown, after: unknown) => {
  const db = sumak({ dialect, schema: after as never })
  return planMigration(db, before as never, after as never)
}

describe("adding a value to oneOf", () => {
  const before = withValues(["draft", "paid"])
  const after = withValues(["draft", "paid", "it's 50%"])

  it("drops and adds the CHECK on PostgreSQL, SQLite and SQL Server, and is not destructive", () => {
    const pg = plan(pgDialect(), before, after)
    expect(pg.steps.map((s) => s.sql)).toEqual([
      'ALTER TABLE "orders" DROP CONSTRAINT "orders_order_status_check"',
      "ALTER TABLE \"orders\" ADD CONSTRAINT \"orders_order_status_check\" CHECK ((\"order_status\" IN ('draft', 'paid', 'it''s 50%')))",
    ])
    expect(pg.hasDestructiveSteps).toBe(false)
    const ms = plan(mssqlDialect(), before, after)
    expect(ms.steps.map((s) => s.sql)).toEqual([
      "ALTER TABLE [orders] DROP CONSTRAINT [orders_order_status_check]",
      "ALTER TABLE [orders] ADD CONSTRAINT [orders_order_status_check] CHECK (([order_status] IN (N'draft', N'paid', N'it''s 50%')))",
    ])
    expect(ms.hasDestructiveSteps).toBe(false)
    const lite = plan(sqliteDialect({ version: "3.53" }), before, after)
    expect(lite.steps.map((s) => s.sql)).toEqual([
      'ALTER TABLE "orders" DROP CONSTRAINT "orders_order_status_check"',
      "ALTER TABLE \"orders\" ADD CONSTRAINT \"orders_order_status_check\" CHECK ((\"order_status\" IN ('draft', 'paid', 'it''s 50%')))",
    ])
    expect(lite.hasDestructiveSteps).toBe(false)
  })

  it("modifies the column on MySQL", () => {
    const my = plan(mysqlDialect(), before, after)
    expect(my.steps.map((s) => s.sql)).toEqual([
      "ALTER TABLE `orders` MODIFY COLUMN `order_status` enum('draft','paid','it''s 50%') NOT NULL",
    ])
    expect(my.hasDestructiveSteps).toBe(false)
  })

  it("plans nothing when the list is the same", () => {
    for (const dialect of [pgDialect(), mysqlDialect(), sqliteDialect(), mssqlDialect()]) {
      expect(plan(dialect, before, withValues(["draft", "paid"])).steps).toEqual([])
    }
  })

  it("adding oneOf to an existing column adds the CHECK", () => {
    const bare = defineSchema({
      casing: "snake_case",
      tables: { orders: { id: integer().primaryKey(), orderStatus: text().notNull() } },
    })
    expect(plan(pgDialect(), bare, before).steps.map((s) => s.sql)).toEqual([
      'ALTER TABLE "orders" ADD CONSTRAINT "orders_order_status_check" CHECK (("order_status" IN (\'draft\', \'paid\')))',
    ])
  })
})

describe("SQLite table options", () => {
  const mk = (options: { strict?: boolean; withoutRowid?: boolean }) =>
    defineSchema({
      tables: {
        kv: defineTable("kv", { k: text().primaryKey(), v: blob() }, options),
      },
    })

  it.each([
    [{ strict: true }, {}],
    [{}, { strict: true }],
    [{ withoutRowid: true }, {}],
    [{}, { withoutRowid: true }],
  ])("a change from %j to %j rebuilds the table", (from, to) => {
    const steps = plan(sqliteDialect(), mk(from), mk(to))
    expect(steps.nodes.map((n) => n.type)).toEqual([
      "create_table",
      "rebuild_copy",
      "drop_table",
      "alter_table",
    ])
    expect(steps.hasDestructiveSteps).toBe(false)
    const rowid = "withoutRowid" in from || "withoutRowid" in to ? "" : "rowid, "
    expect(steps.steps[1]!.sql).toBe(
      `INSERT INTO "__sumak_new_kv" (${rowid}"k", "v") SELECT ${rowid}"k", "v" FROM "kv"`,
    )
  })

  it("a change planned without a dialect throws", () => {
    expect(() => diffSchemas(mk({}), mk({ strict: true }))).toThrow(InvalidMigrationPlanError)
  })

  it("the same options plan nothing", () => {
    const o = { strict: true, withoutRowid: true }
    expect(plan(sqliteDialect(), mk(o), mk(o)).steps).toEqual([])
  })

  it("a new table is created with the options", () => {
    expect(
      plan(sqliteDialect(), defineSchema({ tables: {} }), mk({ strict: true })).steps.map(
        (s) => s.sql,
      ),
    ).toEqual(['CREATE TABLE "kv" ("k" TEXT PRIMARY KEY NOT NULL, "v" BLOB) STRICT'])
  })
})

describe("MySQL timestamp columns", () => {
  const s = defineSchema({
    casing: "snake_case",
    tables: { events: { id: integer().primaryKey(), madeAt: timestamp() } },
  })

  it("plans a datetime(6) column", () => {
    expect(plan(mysqlDialect(), defineSchema({ tables: {} }), s).steps.map((x) => x.sql)).toEqual([
      "CREATE TABLE `events` (`id` integer PRIMARY KEY NOT NULL, `made_at` datetime(6))",
    ])
  })

  it("plans nothing against a table that has datetime(6)", () => {
    expect(plan(mysqlDialect(), s, s).steps).toEqual([])
  })
})
