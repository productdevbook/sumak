import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { SecurityError } from "../../src/errors.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import {
  escapeStringLiteral,
  quoteStringLiteral,
  validateDataType,
  validateOperator,
} from "../../src/utils/security.ts"

const schema = defineSchema({ tables: { users: { id: serial().primaryKey(), age: integer() } } })
const dialects = {
  pg: pgDialect(),
  sqlite: sqliteDialect(),
  mssql: mssqlDialect(),
  mysql: mysqlDialect(),
} as const

function literal(dialect: keyof typeof dialects, value: string): string {
  return sumak({ dialect: dialects[dialect], schema })
    .selectFrom("users")
    .select({ p: sql.lit(value) })
    .toSQL().sql
}

describe("escapeStringLiteral", () => {
  it("doubles a single quote on every dialect", () => {
    for (const dialect of ["pg", "sqlite", "mssql", "mysql"] as const) {
      expect(escapeStringLiteral("it's", dialect)).toBe("it''s")
    }
  })

  it("keeps a backslash as written except on MySQL", () => {
    expect(escapeStringLiteral("a\\b", "pg")).toBe("a\\b")
    expect(escapeStringLiteral("a\\b", "sqlite")).toBe("a\\b")
    expect(escapeStringLiteral("a\\b", "mssql")).toBe("a\\b")
    expect(escapeStringLiteral("a\\b", "mysql")).toBe("a\\\\b")
  })

  it("throws a SecurityError naming the dialect for a NUL character", () => {
    for (const dialect of ["pg", "sqlite", "mssql", "mysql"] as const) {
      expect(() => escapeStringLiteral("a\0b", dialect)).toThrow(SecurityError)
      expect(() => escapeStringLiteral("a\0b", dialect)).toThrow(new RegExp(`${dialect} cannot`))
    }
  })
})

describe("quoteStringLiteral", () => {
  it("prefixes the literal with N on SQL Server only", () => {
    expect(quoteStringLiteral("x", "mssql")).toBe("N'x'")
    expect(quoteStringLiteral("x", "pg")).toBe("'x'")
    expect(quoteStringLiteral("x", "mysql")).toBe("'x'")
    expect(quoteStringLiteral("x", "sqlite")).toBe("'x'")
  })
})

describe("validateOperator", () => {
  it.each(["=", "&&", "-|-", "%>>", "<->>>", "*", "-", "/"])("takes %s", (operator) => {
    expect(() => validateOperator(operator)).not.toThrow()
  })

  it.each(["", "--", "+--", "/*", "*/*", "<->>>>", "= 1", "OR", ";", "='"])(
    "refuses %j",
    (operator) => {
      expect(() => validateOperator(operator)).toThrow(SecurityError)
    },
  )
})

describe("string literals in a query", () => {
  it("prints one backslash as one backslash on pg, sqlite and mssql, and as two on mysql", () => {
    expect(literal("pg", "a\\b")).toBe(`SELECT 'a\\b' AS "p" FROM "users"`)
    expect(literal("sqlite", "a\\b")).toBe(`SELECT 'a\\b' AS "p" FROM "users"`)
    expect(literal("mssql", "a\\b")).toBe("SELECT N'a\\b' AS [p] FROM [users]")
    expect(literal("mysql", "a\\b")).toBe("SELECT 'a\\\\b' AS `p` FROM `users`")
  })

  it("prints every SQL Server string literal as N'…'", () => {
    expect(literal("mssql", "日本")).toBe("SELECT N'日本' AS [p] FROM [users]")
    expect(literal("mssql", "it's")).toBe("SELECT N'it''s' AS [p] FROM [users]")
    expect(literal("pg", "日本")).toBe(`SELECT '日本' AS "p" FROM "users"`)
  })

  it("refuses a NUL character and names the dialect", () => {
    for (const dialect of ["pg", "sqlite", "mssql", "mysql"] as const) {
      expect(() => literal(dialect, "a\0b")).toThrow(SecurityError)
      expect(() => literal(dialect, "a\0b")).toThrow(new RegExp(`${dialect} cannot`))
    }
  })
})

describe("validateDataType — accepts compound precision+suffix types", () => {
  it("accepts TIMESTAMP(6) WITH TIME ZONE", () => {
    expect(() => validateDataType("TIMESTAMP(6) WITH TIME ZONE")).not.toThrow()
  })

  it("accepts TIME(3) WITH TIME ZONE", () => {
    expect(() => validateDataType("TIME(3) WITH TIME ZONE")).not.toThrow()
  })

  it("still accepts bare and array forms", () => {
    expect(() => validateDataType("INTEGER")).not.toThrow()
    expect(() => validateDataType("VARCHAR(255)")).not.toThrow()
    expect(() => validateDataType("NUMERIC(10, 2)")).not.toThrow()
    expect(() => validateDataType("TEXT[]")).not.toThrow()
    expect(() => validateDataType("TIMESTAMP WITH TIME ZONE")).not.toThrow()
    expect(() => validateDataType("DOUBLE PRECISION")).not.toThrow()
  })

  it("still blocks injection attempts", () => {
    expect(() => validateDataType("INTEGER); DROP TABLE t--")).toThrow(SecurityError)
    expect(() => validateDataType('TEXT"; --')).toThrow(SecurityError)
    expect(() => validateDataType("INT/* comment */")).toThrow(SecurityError)
  })
})
