import { describe, expect, it } from "vitest"

import type { FunctionCallNode, SelectNode } from "../src/ast/nodes.ts"
import { createSelectNode, tableRef } from "../src/ast/nodes.ts"
import { compileDDL, ddl } from "../src/ddl.ts"
import { mssqlDialect } from "../src/dialect/mssql.ts"
import { pgDialect } from "../src/dialect/pg.ts"
import { sqliteDialect } from "../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../src/errors.ts"
import { rowNumber } from "../src/pg.ts"
import { PgPrinter } from "../src/printer/pg.ts"
import { column } from "../src/query/expression.ts"
import { integer, serial, text } from "../src/schema/column.ts"
import { defineSchema } from "../src/schema/define-schema.ts"
import { sumak } from "../src/sumak.ts"

describe("Audit #10 regressions", () => {
  describe("INSERT values() rows of different shapes stay aligned", () => {
    const schema = defineSchema({
      tables: {
        users: { id: serial().primaryKey(), name: text().notNull(), age: integer() },
      },
    })
    const db = sumak({ dialect: pgDialect(), schema })

    it("a row missing a column gets DEFAULT there, not a shifted value", () => {
      const q = db.insertInto("users").values({ name: "A", age: 10 }).values({ name: "B" }).toSQL()
      expect(q.sql).toBe('INSERT INTO "users" ("name", "age") VALUES ($1, $2), ($3, DEFAULT)')
      expect(q.params).toEqual(["A", 10, "B"])
    })

    it("two rows with different key order line up by column name", () => {
      const q = db
        .insertInto("users")
        .values({ name: "A", age: 10 })
        .values({ age: 20, name: "B" })
        .toSQL()
      expect(q.sql).toBe('INSERT INTO "users" ("name", "age") VALUES ($1, $2), ($3, $4)')
      expect(q.params).toEqual(["A", 10, "B", 20])
    })

    it("SQLite has no DEFAULT in VALUES, so differing shapes throw", () => {
      const sqlite = sumak({ dialect: sqliteDialect(), schema })
      expect(() =>
        sqlite.insertInto("users").values({ name: "A", age: 10 }).values({ name: "B" }).toSQL(),
      ).toThrow(/rows that omit different columns/)
    })

    it("two rows with same keys in same order — OK", () => {
      const q = db
        .insertInto("users")
        .values({ name: "A", age: 10 })
        .values({ name: "B", age: 20 })
        .toSQL()
      expect(q.sql).toContain("VALUES")
      expect(q.params).toEqual(["A", 10, "B", 20])
    })
  })

  describe("Window-only functions throw when emitted without OVER", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey() } } }),
    })

    it("bare `rowNumber()` in SELECT throws at print time", () => {
      expect(() => db.selectFrom("users").select({ rn: rowNumber() }).toSQL()).toThrow(
        /window function/,
      )
    })

    it("`rowNumber().over({ orderBy })` is allowed", () => {
      const r = db
        .selectFrom("users")
        .select({ rn: rowNumber().over({ orderBy: [column("id")] }) })
        .toSQL()
      expect(r.sql).toContain("ROW_NUMBER() OVER")
    })

    it("raw AST with window-only name also throws at print time", () => {
      const printer = new PgPrinter()
      const fn: FunctionCallNode = { type: "function_call", name: "LAG", args: [] }
      const node: SelectNode = {
        ...createSelectNode(),
        from: tableRef("t"),
        columns: [fn],
      }
      expect(() => printer.print(node)).toThrow(/window function/)
    })
  })

  describe("CREATE VIEW dialect guards", () => {
    it("PG accepts OR REPLACE + asSelect", async () => {
      const db = sumak({
        dialect: pgDialect(),
        schema: defineSchema({
          tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
        }),
      })
      const sel = db.selectFrom("users").select("id").build()
      const r = compileDDL(db, ddl(db).createView("v").orReplace().asSelect(sel).build())
      expect(r.sql).toContain("CREATE OR REPLACE VIEW")
    })

    it("MSSQL rejects OR REPLACE (has no equivalent — use ALTER VIEW)", () => {
      const db = sumak({
        dialect: mssqlDialect(),
        schema: defineSchema({ tables: { users: { id: serial().primaryKey() } } }),
      })
      const sel = db.selectFrom("users").select("id").build()
      expect(() =>
        compileDDL(db, ddl(db).createView("v").orReplace().asSelect(sel).build()),
      ).toThrow(UnsupportedDialectFeatureError)
    })

    it("SQLite rejects OR REPLACE (suggests DROP+CREATE)", () => {
      const db = sumak({
        dialect: sqliteDialect(),
        schema: defineSchema({ tables: { users: { id: serial().primaryKey() } } }),
      })
      const sel = db.selectFrom("users").select("id").build()
      expect(() =>
        compileDDL(db, ddl(db).createView("v").orReplace().asSelect(sel).build()),
      ).toThrow(UnsupportedDialectFeatureError)
    })

    it("OR REPLACE + IF NOT EXISTS together throws (mutually exclusive)", () => {
      const db = sumak({
        dialect: pgDialect(),
        schema: defineSchema({ tables: { users: { id: serial().primaryKey() } } }),
      })
      const sel = db.selectFrom("users").select("id").build()
      expect(() =>
        compileDDL(db, ddl(db).createView("v").orReplace().ifNotExists().asSelect(sel).build()),
      ).toThrow(/mutually exclusive/)
    })
  })
})
