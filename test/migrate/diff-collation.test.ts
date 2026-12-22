import { describe, expect, it } from "vitest"

import { compileDDL, ddl } from "../../src/ddl.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import {
  InvalidSchemaError,
  UnsafeInputError,
  UnsupportedDialectFeatureError,
} from "../../src/errors.ts"
import { sql } from "../../src/index.ts"
import { generateSchemaCode } from "../../src/introspect/generate.ts"
import type { SchemaDef } from "../../src/migrate/diff.ts"
import { lintPlan } from "../../src/migrate/lint.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import type { MigrationOptions } from "../../src/migrate/runner.ts"
import { serializeSchema, stableJson } from "../../src/migrate/snapshot.ts"
import { ColumnBuilder, integer, json, text, uuid, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const dialects = {
  pg: pgDialect(),
  mysql: mysqlDialect(),
  sqlite: sqliteDialect(),
  mssql: mssqlDialect(),
}
type Name = keyof typeof dialects

const connect = (dialect: Dialect) => sumak({ dialect, schema: defineSchema({ tables: {} }) })
const plan = (name: Name, before: SchemaDef, after: SchemaDef, opts: MigrationOptions = {}) =>
  planMigration(connect(dialects[name]), before, after, opts)
const steps = (...args: Parameters<typeof plan>): string[] => plan(...args).steps.map((s) => s.sql)

const each = { pg: "C", mysql: "utf8mb4_bin", sqlite: "NOCASE", mssql: "Latin1_General_BIN2" }
const plain = { t: { a: varchar(20) } }
const collated = { t: { a: varchar(20).collate(each) } }

describe("collate()", () => {
  it.each<[Name, string]>([
    ["pg", 'CREATE TABLE "t" ("a" varchar(20) COLLATE "C")'],
    ["mysql", "CREATE TABLE `t` (`a` varchar(20) COLLATE utf8mb4_bin)"],
    ["sqlite", 'CREATE TABLE "t" ("a" varchar(20) COLLATE "NOCASE")'],
    ["mssql", "CREATE TABLE [t] ([a] nvarchar(20) COLLATE Latin1_General_BIN2)"],
  ])("is printed after the type on %s", (name, expected) => {
    expect(steps(name, {}, collated)).toEqual([expected])
  })

  it("stands before NOT NULL and DEFAULT", () => {
    const t = { a: text().notNull().defaultTo("x").collate("C") }
    expect(steps("pg", {}, { t })).toEqual([
      `CREATE TABLE "t" ("a" text COLLATE "C" NOT NULL DEFAULT 'x')`,
    ])
  })

  it("is refused on a database the record does not name", () => {
    const only = { t: { a: text().collate({ sqlite: "NOCASE" }) } }
    expect(() => steps("pg", {}, only)).toThrow(UnsupportedDialectFeatureError)
    expect(() => steps("pg", {}, only)).toThrow(/collate\(\) on "a"/)
    expect(() => steps("pg", { t: { a: text() } }, only)).toThrow(UnsupportedDialectFeatureError)
    expect(steps("sqlite", {}, only)).toHaveLength(1)
  })

  it("takes a name, not SQL", () => {
    const bad = { t: { a: text().collate('C" NOT NULL; DROP TABLE t; --') } }
    for (const name of Object.keys(dialects) as Name[]) {
      expect(() => steps(name, {}, bad)).toThrow(UnsafeInputError)
    }
    expect(() => text().collate("")).toThrow(InvalidSchemaError)
    expect(() => text().collate({})).toThrow(InvalidSchemaError)
  })

  it("is for text columns", () => {
    // @ts-expect-error: a number has no collation
    expect(() => integer().collate("C")).toThrow(InvalidSchemaError)
    expect(() => uuid().collate("C")).toThrow(/only a text column has a collation/)
  })

  it("is refused on a computed column of SQL Server", () => {
    const t = {
      a: text(),
      b: text()
        .collate("Latin1_General_BIN2")
        .generatedAlwaysAs(sql<string>`a`),
    }
    expect(() => steps("mssql", {}, { t })).toThrow(UnsupportedDialectFeatureError)
  })

  it("is on the table builder", () => {
    const db = connect(dialects.pg)
    const node = ddl(db)
      .createTable("t")
      .addColumn("a", "text", (c) => c.collate("C").notNull())
      .build()
    expect(compileDDL(db, node).sql).toBe('CREATE TABLE "t" ("a" text COLLATE "C" NOT NULL)')
  })
})

describe("a change of the collation", () => {
  it.each<[Name, string]>([
    ["pg", 'ALTER TABLE "t" ALTER COLUMN "a" SET DATA TYPE varchar(20) COLLATE "C"'],
    ["mysql", "ALTER TABLE `t` MODIFY COLUMN `a` varchar(20) COLLATE utf8mb4_bin"],
    ["mssql", "ALTER TABLE [t] ALTER COLUMN [a] nvarchar(20) COLLATE Latin1_General_BIN2 NULL"],
  ])("alters the column on %s", (name, expected) => {
    expect(steps(name, plain, collated)).toEqual([expected])
    expect(steps(name, collated, collated)).toEqual([])
  })

  it.each<[Name, string]>([
    ["pg", 'ALTER TABLE "t" ALTER COLUMN "a" SET DATA TYPE varchar(20)'],
    ["mysql", "ALTER TABLE `t` MODIFY COLUMN `a` varchar(20)"],
    ["mssql", "ALTER TABLE [t] ALTER COLUMN [a] nvarchar(20) NULL"],
  ])("goes back to the default on %s", (name, expected) => {
    expect(steps(name, collated, plain)).toEqual([expected])
  })

  it("rebuilds the table on SQLite and converts no value again", () => {
    const typeMigrations = { "t.a": { using: sql`upper("a")` } }
    expect(steps("sqlite", plain, collated, { typeMigrations })).toEqual([
      'CREATE TABLE "__sumak_new_t" ("a" varchar(20) COLLATE "NOCASE")',
      'INSERT INTO "__sumak_new_t" (rowid, "a") SELECT rowid, "a" FROM "t"',
      'DROP TABLE "t"',
      'ALTER TABLE "__sumak_new_t" RENAME TO "t"',
    ])
    expect(steps("sqlite", collated, plain)[0]).toBe(
      'CREATE TABLE "__sumak_new_t" ("a" varchar(20) COLLATE "BINARY")',
    )
  })

  it("compares names, and the default with no name", () => {
    const lower = { t: { a: varchar(20).collate("nocase") } }
    expect(steps("sqlite", collated, lower)).toEqual([])
    expect(steps("sqlite", plain, { t: { a: varchar(20).collate("BINARY") } })).toEqual([])
    expect(steps("pg", plain, { t: { a: varchar(20).collate("default") } })).toEqual([])
    expect(steps("pg", collated, { t: { a: varchar(20).collate("c") } })).toHaveLength(1)
  })

  it("comes with a new type and a new nullability", () => {
    const wide = { t: { a: varchar(40).collate(each).notNull() } }
    expect(steps("pg", collated, wide)).toEqual([
      'ALTER TABLE "t" ALTER COLUMN "a" SET DATA TYPE varchar(40) COLLATE "C", ALTER COLUMN "a" SET NOT NULL',
    ])
    expect(steps("mysql", collated, wide)).toEqual([
      "ALTER TABLE `t` MODIFY COLUMN `a` varchar(40) COLLATE utf8mb4_bin NOT NULL",
    ])
    const required = { t: { a: varchar(20).collate(each).notNull() } }
    expect(steps("mssql", collated, required)).toEqual([
      "ALTER TABLE [t] ALTER COLUMN [a] nvarchar(20) COLLATE Latin1_General_BIN2 NOT NULL",
    ])
  })

  it("is not written on a json column, whose type has one on MariaDB", () => {
    const live = new ColumnBuilder("json", { keptCollation: "utf8mb4_bin" })
    expect(steps("mysql", { t: { a: live } }, { t: { a: json().notNull() } })).toEqual([
      "ALTER TABLE `t` MODIFY COLUMN `a` json NOT NULL",
    ])
    const plainText = new ColumnBuilder("varchar(20)", { keptCollation: "utf8mb4_bin" })
    expect(steps("mysql", { t: { a: plainText } }, { t: { a: varchar(20).notNull() } })).toEqual([
      "ALTER TABLE `t` MODIFY COLUMN `a` varchar(20) COLLATE utf8mb4_bin NOT NULL",
    ])
  })

  it.each<Name>(["mysql", "mssql"])("is refused on one side of a foreign key on %s", (name) => {
    const tables = (own: ReturnType<typeof code>, ref = own) => ({
      p: { code: own.primaryKey() },
      c: { code: ref.references("p", "code") },
    })
    const code = () => varchar(20)
    const bin = varchar(20).collate(each)
    expect(() => steps(name, tables(code()), tables(bin, code()))).toThrow(
      /cannot change the collation of "p"\."code"/,
    )
  })

  it("is found by the lint", () => {
    const found = (name: Name): string[] =>
      lintPlan(plan(name, plain, collated), { dialect: dialects[name] }).map(
        (f) => `${f.code}: ${f.message}`,
      )
    const message = (more: string): string =>
      `table-rewrite: the new collation of t.a makes the database build its indexes again${more} while it is locked; a unique index fails when two values become equal`
    expect(found("pg")).toEqual([message("")])
    expect(found("mssql")).toEqual([message("")])
    expect(found("mysql")).toEqual([message(" and rewrite the table")])
    expect(found("sqlite")).toHaveLength(1)
  })

  it.each(Object.keys(dialects) as Name[])("survives a snapshot on %s", (name) => {
    const dialect = dialects[name]
    const stored = JSON.parse(stableJson(serializeSchema(collated, dialect))) as ReturnType<
      typeof serializeSchema
    >
    expect(stored.tables.t!.columns[0]!.collation).toBe(each[name])
    const db = connect(dialect)
    expect(planMigration(db, stored, collated).steps).toEqual([])
    expect(planMigration(db, stored, plain).steps.length).toBeGreaterThan(0)
  })
})

it("generated code declares the collation of a column", () => {
  const code = generateSchemaCode({
    dialect: "sqlite",
    tables: [
      {
        name: "t",
        columns: [
          {
            name: "a",
            dataType: "text",
            collation: "NOCASE",
            nullable: false,
            isPrimaryKey: false,
            isUnique: true,
          },
        ],
      },
    ],
  })
  expect(code).toContain('a: text().collate("NOCASE").unique().notNull(),')
})
