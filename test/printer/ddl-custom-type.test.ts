import { describe, expect, it } from "vitest"

import { generateDDL } from "../../src/builder/ddl/db.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import type { SchemaLike } from "../../src/migrate/diff.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { customType, integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const citext = customType<{ data: string }>({ dataType: { pg: "citext", mysql: "varchar(255)" } })
const money = customType<{ data: string }>({ dataType: "money" })

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    accounts: {
      id: serial().primaryKey(),
      loginName: citext().notNull(),
      balanceDue: money(),
      ownerId: integer(),
    },
  },
})

const ddl = (dialect: Dialect, s: SchemaLike = schema): string[] =>
  generateDDL(sumak({ dialect, schema: s as never })).map((q) => q.sql)

describe("DDL of a custom column", () => {
  it("prints the type of the dialect, under the database name", () => {
    expect(ddl(pgDialect())).toEqual([
      'CREATE TABLE "accounts" ("id" serial PRIMARY KEY NOT NULL, "login_name" citext NOT NULL, "balance_due" money, "owner_id" integer)',
    ])
    expect(ddl(mysqlDialect())).toEqual([
      "CREATE TABLE `accounts` (`id` int PRIMARY KEY AUTO_INCREMENT NOT NULL, `login_name` varchar(255) NOT NULL, `balance_due` money, `owner_id` integer)",
    ])
  })

  it.each([
    ["sqlite", sqliteDialect()],
    ["mssql", mssqlDialect()],
  ] as const)("a dialect with no mapping throws on %s", (name, dialect) => {
    expect(() => ddl(dialect as never)).toThrow(UnsupportedDialectFeatureError)
    expect(() => ddl(dialect as never)).toThrow(`customType citext is not supported in ${name}`)
  })

  it("a string type prints on every dialect", () => {
    const only = defineSchema({ tables: { t: { id: serial().primaryKey(), m: money() } } })
    for (const dialect of [pgDialect(), mysqlDialect(), sqliteDialect(), mssqlDialect()]) {
      expect(ddl(dialect as never, only).join()).toContain("money")
    }
  })

  it("a column with no custom type is unaffected", () => {
    const plain = defineSchema({ tables: { t: { id: serial().primaryKey(), n: text() } } })
    expect(ddl(sqliteDialect() as never, plain)).toEqual([
      'CREATE TABLE "t" ("id" integer PRIMARY KEY NOT NULL, "n" text)',
    ])
  })
})

describe("diff and plan with a custom column", () => {
  const withType = (type: ReturnType<typeof citext> | ReturnType<typeof text>) =>
    defineSchema({
      casing: "snake_case",
      tables: { t: { id: serial().primaryKey(), fullName: type } },
    })

  it("diffing for a dialect with no mapping throws", () => {
    expect(() => diffSchemas({}, schema, { dialect: "sqlite" })).toThrow(
      UnsupportedDialectFeatureError,
    )
    expect(() => diffSchemas({}, schema, { dialect: "pg" })).not.toThrow()
  })

  it("changing a text column to a custom type alters it to the dialect's type", () => {
    const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })
    const steps = planMigration(db, withType(text()), withType(citext())).steps.map((s) => s.sql)
    expect(steps).toEqual(['ALTER TABLE "t" ALTER COLUMN "full_name" SET DATA TYPE citext'])
  })

  it("the same custom type on both sides plans nothing", () => {
    const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })
    expect(planMigration(db, withType(citext()), withType(citext())).steps).toEqual([])
  })

  it("a custom type spelled as the existing type plans nothing", () => {
    const same = customType<{ data: string }>({ dataType: { pg: "text" } })
    const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })
    expect(planMigration(db, withType(text()), withType(same())).steps).toEqual([])
  })
})
