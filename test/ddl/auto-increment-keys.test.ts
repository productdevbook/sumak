import { describe, expect, it } from "vitest"

import { compileDDL } from "../../src/ddl.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import { DDLPrinter } from "../../src/printer/ddl.ts"
import { bigserial, serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

const dialects = {
  pg: () => pgDialect(),
  sqlite: sqliteDialect,
  mysql: () => mysqlDialect(),
  mssql: mssqlDialect,
}

const create = (name: keyof typeof dialects, tables: Record<string, any>): string =>
  diffSchemas({}, tables)
    .map(
      (node) =>
        compileDDL(sumak({ dialect: dialects[name](), schema: defineSchema({ tables }) }), node)
          .sql,
    )
    .join("; ")

describe("serial and bigserial no longer imply a primary key", () => {
  it("prints no PRIMARY KEY unless asked", () => {
    expect(create("pg", { t: { id: serial() } })).toBe('CREATE TABLE "t" ("id" serial NOT NULL)')
    expect(create("pg", { t: { id: bigserial() } })).toBe(
      'CREATE TABLE "t" ("id" bigserial NOT NULL)',
    )
    expect(create("pg", { t: { id: serial().primaryKey() } })).toBe(
      'CREATE TABLE "t" ("id" serial PRIMARY KEY NOT NULL)',
    )
  })
})

describe("an auto-increment column that is not a key", () => {
  it("is refused on sqlite and mysql, for both types", () => {
    for (const column of [serial(), bigserial()]) {
      expect(() => create("sqlite", { t: { id: column } })).toThrow(UnsupportedDialectFeatureError)
      expect(() => create("mysql", { t: { id: column } })).toThrow(UnsupportedDialectFeatureError)
    }
    expect(() => create("sqlite", { t: { id: serial() } })).toThrow(
      'auto-increment column "id" that is not the primary key (SQLite only auto-increments an INTEGER PRIMARY KEY; add .primaryKey()) is not supported in sqlite',
    )
    expect(() => create("mysql", { t: { id: serial() } })).toThrow(
      'auto-increment column "id" that is not a key (MySQL needs it in an index; add .primaryKey() or .unique()) is not supported in mysql',
    )
  })

  it("is refused when the AST asks for AUTO_INCREMENT on a plain integer", () => {
    const db = sumak({ dialect: mysqlDialect(), schema: defineSchema({ tables: {} }) })
    expect(() =>
      compileDDL(db, {
        type: "create_table",
        table: { type: "table_ref", name: "t" },
        columns: [
          { type: "column_definition", name: "n", dataType: "integer", autoIncrement: true },
        ],
        constraints: [],
      }),
    ).toThrow(/not a key/)
  })

  it("is accepted on pg and mssql", () => {
    expect(create("pg", { t: { id: serial() } })).toBe('CREATE TABLE "t" ("id" serial NOT NULL)')
    expect(create("mssql", { t: { id: bigserial() } })).toBe(
      "CREATE TABLE [t] ([id] bigint IDENTITY(1,1) NOT NULL)",
    )
  })

  it("is accepted on mysql when it leads a table-level primary key or unique key", () => {
    const keyed = defineTable(
      "t",
      { id: serial(), other: serial() },
      { constraints: { primaryKey: ["id"], uniques: [["other"]] } },
    )
    expect(create("mysql", { t: keyed })).toBe(
      "CREATE TABLE `t` (`id` int AUTO_INCREMENT NOT NULL, `other` int AUTO_INCREMENT NOT NULL, PRIMARY KEY (`id`), UNIQUE (`other`))",
    )
  })

  it("is accepted on sqlite only as the sole column of a table-level primary key", () => {
    const sole = defineTable("t", { id: serial() }, { constraints: { primaryKey: ["id"] } })
    expect(create("sqlite", { t: sole })).toBe(
      'CREATE TABLE "t" ("id" integer NOT NULL, PRIMARY KEY ("id"))',
    )
    const composite = defineTable(
      "t",
      { id: serial(), other: serial() },
      { constraints: { primaryKey: ["other", "id"] } },
    )
    expect(() => create("sqlite", { t: composite })).toThrow(UnsupportedDialectFeatureError)
  })
})

describe("mysql serial types", () => {
  it("serial is int AUTO_INCREMENT and bigserial is bigint AUTO_INCREMENT, so integer and bigint columns can reference them", () => {
    expect(
      create("mysql", { t: { a: serial().primaryKey() }, u: { b: bigserial().primaryKey() } }),
    ).toBe(
      "CREATE TABLE `t` (`a` int PRIMARY KEY AUTO_INCREMENT NOT NULL); CREATE TABLE `u` (`b` bigint PRIMARY KEY AUTO_INCREMENT NOT NULL)",
    )
  })

  it("does not repeat AUTO_INCREMENT when autoIncrement is also set", () => {
    const db = sumak({ dialect: mysqlDialect(), schema: defineSchema({ tables: {} }) })
    expect(
      compileDDL(db, {
        type: "create_table",
        table: { type: "table_ref", name: "t" },
        columns: [
          {
            type: "column_definition",
            name: "id",
            dataType: "serial",
            primaryKey: true,
            autoIncrement: true,
          },
        ],
        constraints: [],
      }).sql,
    ).toBe("CREATE TABLE `t` (`id` int PRIMARY KEY AUTO_INCREMENT)")
  })
})

describe("autoIncrement emits dialect-correct keyword", () => {
  const node = {
    type: "create_table" as const,
    table: { type: "table_ref" as const, name: "users" },
    columns: [
      {
        type: "column_definition" as const,
        name: "id",
        dataType: "INTEGER",
        primaryKey: true,
        autoIncrement: true,
      },
    ],
    constraints: [],
  }

  it("PG rewrites INTEGER to SERIAL", () => {
    const r = new DDLPrinter("pg").print(node)
    expect(r.sql).toContain("SERIAL")
    expect(r.sql).not.toContain("INTEGER")
  })

  it("MSSQL emits IDENTITY(1,1)", () => {
    const r = new DDLPrinter("mssql").print(node)
    expect(r.sql).toContain("IDENTITY(1,1)")
  })

  it("SQLite emits AUTOINCREMENT when combined with PK", () => {
    const r = new DDLPrinter("sqlite").print(node)
    expect(r.sql).toContain("AUTOINCREMENT")
  })

  it("MySQL emits AUTO_INCREMENT (unchanged)", () => {
    const r = new DDLPrinter("mysql").print(node)
    expect(r.sql).toContain("AUTO_INCREMENT")
  })

  it("PG BIGINT becomes BIGSERIAL", () => {
    const bigNode = {
      ...node,
      columns: [
        {
          type: "column_definition" as const,
          name: "id",
          dataType: "BIGINT",
          primaryKey: true,
          autoIncrement: true,
        },
      ],
    }
    const r = new DDLPrinter("pg").print(bigNode)
    expect(r.sql).toContain("BIGSERIAL")
  })
})
