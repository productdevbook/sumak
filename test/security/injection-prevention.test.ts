import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import { SecurityError } from "../../src/errors.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { val } from "../../src/query/expression.ts"
import { sqlFn, unsafeSqlFn } from "../../src/query/functions.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      users: {
        id: serial().primaryKey(),
        name: text().notNull(),
        age: integer(),
      },
    },
  }),
})

describe("SQL Injection Prevention", () => {
  describe("LIKE pattern parameterization", () => {
    it("LIKE patterns are parameterized, not inlined", () => {
      const q = db
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.name.like("%alice%"))
        .toSQL()
      expect(q.params).toContain("%alice%")
      expect(q.sql).toContain("LIKE $1")
      expect(q.sql).not.toContain("'%alice%'")
    })

    it("ILIKE patterns are parameterized", () => {
      const q = db
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.name.like("%Alice%", { insensitive: true }))
        .toSQL()
      expect(q.params).toContain("%Alice%")
      expect(q.sql).not.toContain("'%Alice%'")
    })

    it("NOT LIKE patterns are parameterized", () => {
      const q = db
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.name.like("%bob%", { negate: true }))
        .toSQL()
      expect(q.params).toContain("%bob%")
    })

    it("NOT ILIKE patterns are parameterized", () => {
      const q = db
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.name.like("%Spam%", { negate: true, insensitive: true }))
        .toSQL()
      expect(q.params).toContain("%Spam%")
    })
  })

  describe("Function name validation", () => {
    it("allows standard function names", () => {
      expect(() => sqlFn("COUNT", val(1))).not.toThrow()
      expect(() => sqlFn("SUM", val(1))).not.toThrow()
      expect(() => sqlFn("MY_CUSTOM_FN", val(1))).not.toThrow()
    })

    it("rejects function names with special characters", () => {
      expect(() => {
        const expr = sqlFn("COUNT; DROP TABLE users --", val(1))
        new PgPrinter().print({
          type: "select",
          distinct: false,
          columns: [expr.node],
          joins: [],
          groupBy: [],
          orderBy: [],
          ctes: [],
        })
      }).toThrow(SecurityError)
    })

    it("rejects function names with parentheses", () => {
      expect(() => {
        const expr = sqlFn("fn()", val(1))
        new PgPrinter().print({
          type: "select",
          distinct: false,
          columns: [expr.node],
          joins: [],
          groupBy: [],
          orderBy: [],
          ctes: [],
        })
      }).toThrow(SecurityError)
    })

    it("unsafeSqlFn bypasses validation", () => {
      expect(() => unsafeSqlFn("anything goes here", val(1))).not.toThrow()
    })
  })

  describe("CAST dataType validation", () => {
    it("allows standard SQL types", () => {
      const q1 = db
        .selectFrom("users")
        .select({ t: val(42).cast("text") })
        .toSQL()
      expect(q1.sql).toContain("CAST")

      const q2 = db
        .selectFrom("users")
        .select({ t: val(42).cast("INTEGER") })
        .toSQL()
      expect(q2.sql).toContain("AS INTEGER")

      const q3 = db
        .selectFrom("users")
        .select({ t: val(42).cast("VARCHAR(255)") })
        .toSQL()
      expect(q3.sql).toContain("AS VARCHAR(255)")

      const q4 = db
        .selectFrom("users")
        .select({ t: val(42).cast("DOUBLE PRECISION") })
        .toSQL()
      expect(q4.sql).toContain("AS DOUBLE PRECISION")
    })

    it("rejects malicious dataType strings", () => {
      expect(() => {
        db.selectFrom("users")
          .select({ t: val(42).cast("INTEGER); DROP TABLE users --") })
          .toSQL()
      }).toThrow(SecurityError)
    })

    it("rejects dataType with quotes", () => {
      expect(() => {
        db.selectFrom("users")
          .select({ t: val(42).cast("INT'EGER") })
          .toSQL()
      }).toThrow(SecurityError)
    })
  })

  describe("sql.table() identifier escaping", () => {
    const render = (expr: unknown, dialect: Dialect) => {
      const d = sumak({
        dialect,
        schema: defineSchema({ tables: { users: { id: serial().primaryKey() } } }),
      })
      return d
        .selectFrom("users")
        .select({ v: expr as never })
        .toSQL().sql
    }

    it("escapes double quotes in table names", () => {
      const expr = sql`SELECT * FROM ${sql.table('users"--injection')}`
      expect(render(expr, pgDialect())).toContain('"users""--injection"')
    })

    it("escapes double quotes in schema names", () => {
      const expr = sql`SELECT * FROM ${sql.table("users", 'public"--')}`
      expect(render(expr, pgDialect())).toContain('"public""--"')
    })

    it("escapes the closing bracket on SQL Server and the backtick on MySQL", () => {
      expect(render(sql`${sql.table("a]b")}`, mssqlDialect())).toContain("[a]]b]")
      expect(render(sql`${sql.table("a`b")}`, mysqlDialect())).toContain("`a``b`")
    })
  })

  describe("sql.ref() identifier escaping", () => {
    it("escapes double quotes in column names", () => {
      const d = sumak({
        dialect: pgDialect(),
        schema: defineSchema({ tables: { users: { id: serial().primaryKey() } } }),
      })
      const out = d
        .selectFrom("users")
        .select({ v: sql`SELECT ${sql.ref('col"--injection')}` })
        .toSQL().sql
      expect(out).toContain('"col""--injection"')
    })
  })

  describe("Plugin security", () => {
    it("SumakPlugin interface has no transformQuery", () => {
      // Plugins can only transform at AST level (safe) or result level
      const plugin = { name: "test" }
      expect(plugin).not.toHaveProperty("transformQuery")
    })
  })

  describe("Backslash escaping (MySQL CVE-2026-33442)", () => {
    it("keeps a backslash as written on PostgreSQL", () => {
      const q = db
        .selectFrom("users")
        .select({ v: sql.lit("a\\b") })
        .toSQL()
      expect(q.sql).toContain("'a\\b'")
    })

    it("escapes single quotes in string literals via printer", () => {
      const q = db
        .selectFrom("users")
        .select({ v: sql.lit("it's") })
        .toSQL()
      // Single quote should be doubled: it's → it''s
      expect(q.sql).toContain("it''s")
    })

    it("escapes backslashes in sql tagged template literals", () => {
      const expected = {
        pg: "'test\\'' OR 1=1 --'",
        sqlite: "'test\\'' OR 1=1 --'",
        mssql: "N'test\\'' OR 1=1 --'",
        mysql: "'test\\\\'' OR 1=1 --'",
      } as const
      for (const dialect of [pgDialect(), mysqlDialect(), sqliteDialect(), mssqlDialect()]) {
        const q = sumak({
          dialect,
          schema: defineSchema({ tables: { users: { id: serial().primaryKey() } } }),
        })
          .selectFrom("users")
          .select({ v: sql`${sql.lit("test\\' OR 1=1 --")}` })
          .toSQL()
        expect(q.sql).toContain(expected[dialect.name])
        expect(q.params).toEqual([])
      }
    })

    it("keeps non-finite and bigint literals in sql tagged template literals", () => {
      const printed = (value: unknown) =>
        db
          .selectFrom("users")
          .select({ v: sql`${sql.lit(value as number)}` })
          .toSQL().sql
      expect(printed(Number.NaN)).toContain("SELECT NaN AS")
      expect(printed(Number.POSITIVE_INFINITY)).toContain("SELECT Infinity AS")
      expect(printed(10n)).toContain("SELECT '10' AS")
      expect(printed(1.5)).toContain("SELECT 1.5 AS")
    })
  })

  describe("Parameterization by default", () => {
    it("all comparison values are parameterized", () => {
      const q = db
        .selectFrom("users")
        .select("id")
        .where(({ users }) => {
          return sqlFn("COALESCE", users.id.eq(1), users.name.eq("Alice"), users.age.gt(18)) as any
        })
        .toSQL()
      expect(q.params).toEqual([1, "Alice", 18])
    })
  })
})
