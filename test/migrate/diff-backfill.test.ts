import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import { SumakError } from "../../src/errors.ts"
import type { DiffOptions, SchemaLike } from "../../src/migrate/diff.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const before = { t: { id: serial().primaryKey() } }

function plan(dialect: Dialect, after: SchemaLike, backfill?: DiffOptions["backfill"]): string[] {
  const db = sumak({ dialect, schema: defineSchema({ tables: {} }) })
  return planMigration(db, before, after, backfill ? { backfill } : {}).steps.map((s) => s.sql)
}

describe("adding a NOT NULL column without a default", () => {
  const after = { t: { id: serial().primaryKey(), b: text().notNull() } }

  it("throws at plan time and names the fix", () => {
    const run = () => plan(pgDialect(), after)
    expect(run).toThrow(SumakError)
    expect(run).toThrow(
      '"t"."b" is NOT NULL with no default; add .defaultTo() or a backfill: { "t.b": sql`…` }',
    )
  })

  it("adds nullable, backfills, then sets NOT NULL", () => {
    expect(plan(pgDialect(), after, { "t.b": sql`''` })).toEqual([
      'ALTER TABLE "t" ADD COLUMN "b" text',
      'UPDATE "t" SET "b" = \'\'',
      'ALTER TABLE "t" ALTER COLUMN "b" SET NOT NULL',
    ])
  })

  it("does the same on mysql and mssql with the full column restated", () => {
    expect(plan(mysqlDialect(), after, { "t.b": sql`''` })).toEqual([
      "ALTER TABLE `t` ADD COLUMN `b` text",
      "UPDATE `t` SET `b` = ''",
      "ALTER TABLE `t` MODIFY COLUMN `b` text NOT NULL",
    ])
    expect(plan(mssqlDialect(), after, { "t.b": sql`''` })).toEqual([
      "ALTER TABLE [t] ADD [b] nvarchar(max)",
      "UPDATE [t] SET [b] = ''",
      "ALTER TABLE [t] ALTER COLUMN [b] nvarchar(max) NOT NULL",
    ])
  })

  it("uses the backfill as the default on sqlite, which cannot change nullability", () => {
    expect(plan(sqliteDialect(), after, { "t.b": sql`''` })).toEqual([
      'ALTER TABLE "t" ADD COLUMN "b" text NOT NULL DEFAULT \'\'',
    ])
  })

  it("keeps the single step when the column has a default", () => {
    const withDefault = { t: { id: serial().primaryKey(), b: text().notNull().defaultTo("") } }
    expect(plan(pgDialect(), withDefault)).toEqual([
      'ALTER TABLE "t" ADD COLUMN "b" text NOT NULL DEFAULT \'\'',
    ])
  })

  it("does not ask for a backfill on a nullable column, a primary key or a new table", () => {
    expect(plan(pgDialect(), { t: { id: serial().primaryKey(), b: integer() } })).toHaveLength(1)
    const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })
    expect(planMigration(db, {}, after).steps).toHaveLength(1)
  })
})
