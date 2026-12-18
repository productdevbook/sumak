import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import type { SchemaLike } from "../../src/migrate/diff.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

function plan(dialect: Dialect, before: SchemaLike, after: SchemaLike): string[] {
  const db = sumak({ dialect, schema: defineSchema({ tables: {} }) })
  return planMigration(db, before, after).steps.map((s) => s.sql)
}

const table = (column: string | undefined, table: string | undefined) => ({
  t: defineTable(
    "t",
    { id: serial().primaryKey(), a: column === undefined ? text() : text().comment(column) },
    table === undefined ? {} : { comment: table },
  ),
})

const mssqlTarget = (level2: boolean): string =>
  "@level0type = N'SCHEMA', @level0name = N'dbo', @level1type = N'TABLE', @level1name = N't'" +
  (level2 ? ", @level2type = N'COLUMN', @level2name = N'a'" : "")

describe("planMigration — comments follow the dialect", () => {
  it("sqlite plans no comment step", () => {
    expect(plan(sqliteDialect(), {}, table("one", "tbl"))).toEqual([
      'CREATE TABLE "t" ("id" integer PRIMARY KEY NOT NULL, "a" text)',
    ])
    expect(plan(sqliteDialect(), table("one", "tbl"), table("two", "tbl2"))).toEqual([])
    expect(plan(sqliteDialect(), table("one", "tbl"), table(undefined, undefined))).toEqual([])
  })

  it("mssql adds extended properties for a new table", () => {
    expect(plan(mssqlDialect(), {}, table("one", "tbl")).slice(1)).toEqual([
      `EXEC sp_addextendedproperty @name = N'MS_Description', @value = N'tbl', ${mssqlTarget(false)}`,
      `EXEC sp_addextendedproperty @name = N'MS_Description', @value = N'one', ${mssqlTarget(true)}`,
    ])
  })

  it("mssql updates an existing description", () => {
    expect(plan(mssqlDialect(), table("one", "tbl"), table("two", "tbl2"))).toEqual([
      `EXEC sp_updateextendedproperty @name = N'MS_Description', @value = N'tbl2', ${mssqlTarget(false)}`,
      `EXEC sp_updateextendedproperty @name = N'MS_Description', @value = N'two', ${mssqlTarget(true)}`,
    ])
  })

  it("mssql adds a description to a column that had none, and drops a removed one", () => {
    expect(plan(mssqlDialect(), table(undefined, undefined), table("one", undefined))).toEqual([
      `EXEC sp_addextendedproperty @name = N'MS_Description', @value = N'one', ${mssqlTarget(true)}`,
    ])
    expect(plan(mssqlDialect(), table("one", undefined), table(undefined, undefined))).toEqual([
      `EXEC sp_dropextendedproperty @name = N'MS_Description', ${mssqlTarget(true)}`,
    ])
  })

  it("mssql escapes quotes in the description", () => {
    expect(plan(mssqlDialect(), {}, table("it's", undefined))[1]).toContain("@value = N'it''s'")
  })

  it("mysql changes a column comment with one MODIFY COLUMN carrying the full definition", () => {
    expect(plan(mysqlDialect(), table("one", undefined), table("two", undefined))).toEqual([
      "ALTER TABLE `t` MODIFY COLUMN `a` text COMMENT 'two'",
    ])
  })

  it("mysql creates a table with the comment inline and no standalone column step", () => {
    expect(plan(mysqlDialect(), {}, table("one", "tbl"))).toEqual([
      "CREATE TABLE `t` (`id` int PRIMARY KEY AUTO_INCREMENT NOT NULL, `a` text COMMENT 'one')",
      "ALTER TABLE `t` COMMENT = 'tbl'",
    ])
  })

  it("pg keeps COMMENT ON", () => {
    expect(plan(pgDialect(), table("one", undefined), table("two", undefined))).toEqual([
      'COMMENT ON COLUMN "t"."a" IS \'two\'',
    ])
  })
})
