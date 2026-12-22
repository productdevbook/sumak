import { describe, expect, it } from "vitest"

import { compileDDL, ddl } from "../../src/ddl.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import type { Row } from "../../src/driver/types.ts"
import { InvalidSchemaError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { sql } from "../../src/index.ts"
import { generateSchemaCode } from "../../src/introspect/generate.ts"
import { introspectMysql } from "../../src/introspect/mysql.ts"
import type { SchemaDef } from "../../src/migrate/diff.ts"
import { lintPlan } from "../../src/migrate/lint.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { serializeSchema, stableJson } from "../../src/migrate/snapshot.ts"
import { customType, integer, text, timestamp, timestamptz } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"

const connect = (dialect: Dialect) => sumak({ dialect, schema: defineSchema({ tables: {} }) })
const plan = (before: SchemaDef, after: SchemaDef, dialect: Dialect = mysqlDialect()) =>
  planMigration(connect(dialect), before, after)
const steps = (...args: Parameters<typeof plan>): string[] => plan(...args).steps.map((s) => s.sql)

const now = sql<Date>`CURRENT_TIMESTAMP`
const plain = { t: { at: timestamp().notNull().defaultTo(now) } }
const touched = { t: { at: timestamp().notNull().defaultTo(now).onUpdateNow() } }

describe("onUpdateNow()", () => {
  it("has the precision of the column", () => {
    const seconds = customType<{ data: Date }>({ dataType: "timestamp" })
    const millis = customType<{ data: Date }>({ dataType: { mysql: "datetime(3)" } })
    const t = {
      a: timestamp().onUpdateNow(),
      b: timestamptz().onUpdateNow(),
      c: seconds().onUpdateNow(),
      d: millis().onUpdateNow(),
    }
    expect(steps({}, { t })).toEqual([
      "CREATE TABLE `t` (`a` datetime(6) ON UPDATE CURRENT_TIMESTAMP(6), `b` datetime(6) ON UPDATE CURRENT_TIMESTAMP(6), `c` timestamp ON UPDATE CURRENT_TIMESTAMP, `d` datetime(3) ON UPDATE CURRENT_TIMESTAMP(3))",
    ])
  })

  it("stands after the default", () => {
    expect(steps({}, touched)).toEqual([
      "CREATE TABLE `t` (`at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6))",
    ])
    expect(
      steps({ t: { id: integer() } }, { t: { id: integer(), at: timestamp().onUpdateNow() } }),
    ).toEqual(["ALTER TABLE `t` ADD COLUMN `at` datetime(6) ON UPDATE CURRENT_TIMESTAMP(6)"])
  })

  it.each([
    ["pg", pgDialect()],
    ["sqlite", sqliteDialect()],
    ["mssql", mssqlDialect()],
  ] as [string, Dialect][])("is refused by name on %s", (_name, dialect) => {
    expect(() => steps({}, touched, dialect)).toThrow(UnsupportedDialectFeatureError)
    expect(() => steps({}, touched, dialect)).toThrow(/onUpdateNow\(\) on "at"/)
    expect(() => steps(plain, touched, dialect)).toThrow(UnsupportedDialectFeatureError)
    const off = { t: { at: timestamp().notNull().defaultTo(now).onUpdateNow(false) } }
    expect(steps(plain, off, dialect)).toEqual([])
  })

  it("is for timestamp and datetime columns the application may write", () => {
    expect(() => text().onUpdateNow()).toThrow(InvalidSchemaError)
    expect(() =>
      customType<{ data: Date }>({ dataType: { pg: "timestamp" } })().onUpdateNow(),
    ).toThrow(/only a timestamp or datetime column of MySQL/)
    const at = timestamp()
      .generatedAlwaysAs(sql<Date>`other`)
      .onUpdateNow()
    expect(() => defineSchema({ tables: { t: { at } } })).toThrow(InvalidSchemaError)
  })

  it("is on the table builder", () => {
    const db = connect(mysqlDialect())
    const node = ddl(db)
      .createTable("t")
      .addColumn("a", "timestamp", (c) => c.onUpdateNow())
      .build()
    expect(compileDDL(db, node).sql).toBe(
      "CREATE TABLE `t` (`a` datetime(6) ON UPDATE CURRENT_TIMESTAMP(6))",
    )
    const wrong = ddl(db)
      .createTable("t")
      .addColumn("a", "text", (c) => c.onUpdateNow())
      .build()
    expect(() => compileDDL(db, wrong)).toThrow(/its type is text, not timestamp or datetime/)
  })
})

describe("a change of ON UPDATE CURRENT_TIMESTAMP", () => {
  it("restates the column", () => {
    expect(steps(plain, touched)).toEqual([
      "ALTER TABLE `t` MODIFY COLUMN `at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)",
    ])
    expect(steps(touched, plain)).toEqual([
      "ALTER TABLE `t` MODIFY COLUMN `at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)",
    ])
    expect(steps(touched, touched)).toEqual([])
  })

  it("stays through another change of the column", () => {
    const nullable = { t: { at: timestamp().onUpdateNow() } }
    expect(steps(touched, nullable)).toEqual([
      "ALTER TABLE `t` MODIFY COLUMN `at` datetime(6) ON UPDATE CURRENT_TIMESTAMP(6)",
    ])
  })

  it("stays through a new default, and goes with one", () => {
    const at = timestamp()
      .notNull()
      .defaultTo(sql`'2001-01-01'`)
    expect(steps(touched, { t: { at: at.onUpdateNow() } })).toEqual([
      "ALTER TABLE `t` MODIFY COLUMN `at` datetime(6) NOT NULL DEFAULT '2001-01-01' ON UPDATE CURRENT_TIMESTAMP(6)",
    ])
    expect(steps(touched, { t: { at } })).toEqual([
      "ALTER TABLE `t` MODIFY COLUMN `at` datetime(6) NOT NULL DEFAULT '2001-01-01'",
    ])
  })

  it("takes the precision of a new type, and so does the default", () => {
    const millis = customType<{ data: Date }>({ dataType: { mysql: "datetime(3)" } })
    const at = millis().notNull().defaultTo(now).onUpdateNow()
    expect(steps(touched, { t: { at } })).toEqual([
      "ALTER TABLE `t` MODIFY COLUMN `at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)",
    ])
  })

  it("has no lint finding of its own", () => {
    expect(lintPlan(plan(plain, touched), { dialect: mysqlDialect() })).toEqual([])
  })

  it("survives a snapshot", () => {
    const dialect = mysqlDialect()
    const stored = JSON.parse(stableJson(serializeSchema(touched, dialect))) as ReturnType<
      typeof serializeSchema
    >
    expect(stored.tables.t!.columns[0]!.onUpdateNow).toBe(true)
    const db = connect(dialect)
    expect(planMigration(db, stored, touched).steps).toEqual([])
    expect(planMigration(db, stored, plain).steps).toHaveLength(1)
  })
})

it("introspection reads it and the generated code declares it", async () => {
  const column = (name: string, type: string, extra: string): Row => ({
    table_name: "t",
    column_name: name,
    is_nullable: "NO",
    data_type: type.replace(/\(.*/, ""),
    column_type: type,
    column_default: "CURRENT_TIMESTAMP(6)",
    column_key: "",
    extra,
  })
  const driver = mockDriver("mysql", {
    query: async (text) => {
      if (/FROM information_schema\.tables/i.test(text)) return [{ table_name: "t" }]
      if (!/FROM information_schema\.columns/i.test(text)) return []
      return [
        column("a", "datetime(6)", "DEFAULT_GENERATED on update CURRENT_TIMESTAMP(6)"),
        column("b", "datetime(6)", "DEFAULT_GENERATED"),
      ]
    },
    execute: async () => ({ affected: 0 }),
  })
  const schema = await introspectMysql(driver)
  expect(schema.warnings ?? []).toEqual([])
  expect(schema.tables[0]!.columns.map((c) => c.onUpdateNow)).toEqual([true, undefined])
  const code = generateSchemaCode(schema)
  expect(code).toMatch(/a: timestamp\(\)\.notNull\(\)\.defaultTo\(.*\)\.onUpdateNow\(\),/)
  expect(code).toMatch(/b: timestamp\(\)\.notNull\(\)\.defaultTo\([^\n]*\),/)
  expect(code.match(/onUpdateNow/g)).toHaveLength(1)
})
