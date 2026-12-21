import { PGlite } from "@electric-sql/pglite"
import Database from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { InvalidSchemaError } from "../../src/errors.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { applyMigration, planMigration, runPlan } from "../../src/migrate/runner.ts"
import { sql } from "../../src/query/sql.ts"
import { bigint, integer, json, jsonb, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { liveSqliteDialect } from "../helpers/live-server.ts"
import { pgliteDriver } from "./pglite-driver.ts"

const make = (columns: Record<string, any>) =>
  defineSchema({
    casing: "snake_case",
    tables: { rows: { id: integer().primaryKey(), ...columns } },
  })

const engines = [
  ["pg", async () => ({ dialect: pgDialect(), driver: pgliteDriver(await PGlite.create()) })],
  [
    "sqlite",
    async () => ({
      dialect: liveSqliteDialect(),
      driver: betterSqlite3Driver(new Database(":memory:") as never),
    }),
  ],
] as const

async function migrate(
  open: (typeof engines)[number][1],
  before: ReturnType<typeof make>,
  after: ReturnType<typeof make>,
  columns: Record<string, string> = {},
) {
  const db = sumak({ ...(await open()), schema: after })
  await applyMigration(db, {}, before)
  const plan = planMigration(db, before, after, {
    allowDestructive: true,
    renames: { columns },
  })
  await runPlan(db, plan)
  const live = await readLiveSchema(db, after)
  expect(planMigration(db, live.before, after).steps).toEqual([])
  expect(plan.nodes).toHaveLength(plan.steps.length)
  return db
}

describe.each(engines)("%s: one statement per step", (_name, open) => {
  it("renames, adds and drops several columns of one table", async () => {
    await migrate(
      open,
      make({ oldName: text(), goneA: text(), goneB: text() }),
      make({ newName: text(), addA: text(), addB: integer() }),
      { "rows.old_name": "new_name" },
    )
  })

  it("renames two columns", async () => {
    await migrate(
      open,
      make({ oneOld: text(), twoOld: text() }),
      make({ oneNew: text(), twoNew: text() }),
      { "rows.one_old": "one_new", "rows.two_old": "two_new" },
    )
  })

  it("prints bigint and JSON defaults", async () => {
    const db = await migrate(
      open,
      make({}),
      make({
        big: bigint().notNull().defaultTo(9007199254740993n),
        list: json().defaultTo([]),
        tree: jsonb().defaultTo({ a: "it's" }),
      }),
    )
    await db.insertInto("rows").values({ id: 1 }).exec()
    expect(await db.selectFrom("rows").selectAll().one()).toEqual({
      id: 1,
      big: 9007199254740993n,
      list: [],
      tree: { a: "it's" },
    })
  })
})

describe("planned steps", () => {
  it("mssql renames a column before it changes it by its new name", () => {
    const before = make({ oldName: integer() })
    const after = make({ newName: bigint() })
    const db = sumak({ dialect: mssqlDialect(), schema: after })
    const plan = planMigration(db, before, after, {
      renames: { columns: { "rows.old_name": "new_name" } },
    })
    expect(plan.steps.map((s) => s.sql)).toEqual([
      "EXEC sp_rename N'rows.old_name', N'new_name', N'COLUMN'",
      "ALTER TABLE [rows] ALTER COLUMN [new_name] bigint NULL",
    ])
  })

  it("mysql batches all but renames", () => {
    const before = make({ oldName: integer() })
    const after = make({ newName: bigint(), added: text() })
    const db = sumak({ dialect: mysqlDialect(), schema: after })
    const plan = planMigration(db, before, after, {
      renames: { columns: { "rows.old_name": "new_name" } },
    })
    expect(plan.steps.map((s) => s.sql)).toEqual([
      "ALTER TABLE `rows` RENAME COLUMN `old_name` TO `new_name`",
      "ALTER TABLE `rows` ADD COLUMN `added` text, MODIFY COLUMN `new_name` bigint",
    ])
  })

  it("mysql changes a text default with MODIFY", () => {
    const before = make({
      note: text(),
      code: integer(),
      state: text().oneOf(["a", "b"]),
      at: timestamp(),
    })
    const after = make({
      note: text().defaultTo("x"),
      code: integer().defaultTo(1),
      state: text().oneOf(["a", "b"]).defaultTo("a"),
      at: timestamp().defaultTo(sql`CURRENT_TIMESTAMP`),
    })
    const db = sumak({ dialect: mysqlDialect(), schema: after })
    expect(planMigration(db, before, after).steps.map((s) => s.sql)).toEqual([
      "ALTER TABLE `rows` MODIFY COLUMN `note` text DEFAULT ('x'), ALTER COLUMN `code` SET DEFAULT 1, ALTER COLUMN `state` SET DEFAULT 'a', MODIFY COLUMN `at` datetime(6) DEFAULT CURRENT_TIMESTAMP(6)",
    ])
  })

  it("mysql leaves a nullable column NULL by default when its default is removed", () => {
    const before = make({
      note: text().defaultTo("x"),
      code: integer().defaultTo(1),
      kept: integer().notNull().defaultTo(1),
    })
    const after = make({ note: text(), code: integer(), kept: integer().notNull() })
    const db = sumak({ dialect: mysqlDialect(), schema: after })
    expect(planMigration(db, before, after).steps.map((s) => s.sql)).toEqual([
      "ALTER TABLE `rows` MODIFY COLUMN `note` text, ALTER COLUMN `code` SET DEFAULT NULL, ALTER COLUMN `kept` DROP DEFAULT",
    ])
  })

  it("refuses a default that has no SQL form", () => {
    const schema = make({ at: timestamp().defaultTo(new Date(0)) })
    const db = sumak({ dialect: pgDialect(), schema })
    expect(() => planMigration(db, {}, schema)).toThrow(InvalidSchemaError)
  })
})
