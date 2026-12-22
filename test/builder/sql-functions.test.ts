import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { val } from "../../src/query/expression.ts"
import {
  abs,
  ceil,
  concat,
  currentTimestamp,
  floor,
  greatest,
  least,
  length,
  lower,
  now,
  nullif,
  round,
  substring,
  trim,
  upper,
} from "../../src/query/functions.ts"
import { serial, text, integer } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      users: {
        id: serial().primaryKey(),
        name: text().notNull(),
        email: text().notNull(),
        age: integer(),
      },
    },
  }),
})

describe("String functions", () => {
  it("UPPER()", () => {
    const q = db
      .selectFrom("users")
      .select({ u: upper(val("hello")) })
      .toSQL()
    expect(q.sql).toContain("UPPER($1)")
    expect(q.params).toEqual(["hello"])
  })

  it("LOWER()", () => {
    const q = db
      .selectFrom("users")
      .select({ l: lower(val("HELLO")) })
      .toSQL()
    expect(q.sql).toContain("LOWER($1)")
    expect(q.params).toEqual(["HELLO"])
  })

  it("CONCAT()", () => {
    const q = db
      .selectFrom("users")
      .select({ joined: concat(val("a"), val("b"), val("c")) })
      .toSQL()
    expect(q.sql).toContain("CONCAT(")
    expect(q.sql).toContain("CONCAT($1::text, $2::text, $3::text)")
    expect(q.params).toEqual(["a", "b", "c"])
  })

  it("SUBSTRING()", () => {
    const q = db
      .selectFrom("users")
      .select({ sub: substring(val("hello"), 2, 3) })
      .toSQL()
    expect(q.sql).toContain("SUBSTRING(")
  })

  it("SUBSTRING() without length", () => {
    const q = db
      .selectFrom("users")
      .select({ sub: substring(val("hello"), 2) })
      .toSQL()
    expect(q.sql).toContain("SUBSTRING($1, 2)")
    expect(q.params).toEqual(["hello"])
  })

  it("TRIM()", () => {
    const q = db
      .selectFrom("users")
      .select({ t: trim(val("  hi  ")) })
      .toSQL()
    expect(q.sql).toContain("TRIM(")
  })

  it("LENGTH()", () => {
    const q = db
      .selectFrom("users")
      .select({ len: length(val("hello")) })
      .toSQL()
    expect(q.sql).toContain("LENGTH($1)")
    expect(q.params).toEqual(["hello"])
  })
})

describe("Date/Time functions", () => {
  it("NOW()", () => {
    const q = db.selectFrom("users").select({ ts: now() }).toSQL()
    expect(q.sql).toContain("NOW()")
  })

  it("CURRENT_TIMESTAMP", () => {
    // Printed as a bare SQL:92 keyword (no parens) — portable across
    // pg/mysql/sqlite/mssql. MSSQL specifically rejects CURRENT_TIMESTAMP().
    const q = db.selectFrom("users").select({ ts: currentTimestamp() }).toSQL()
    expect(q.sql).toMatch(/\bCURRENT_TIMESTAMP\b/)
    expect(q.sql).not.toContain("CURRENT_TIMESTAMP()")
  })
})

describe("Numeric functions", () => {
  it("ABS()", () => {
    const q = db
      .selectFrom("users")
      .select({ a: abs(val(-5)) })
      .toSQL()
    expect(q.sql).toContain("ABS(")
  })

  it("ROUND()", () => {
    const q = db
      .selectFrom("users")
      .select({ r: round(val(3.14159), 2) })
      .toSQL()
    expect(q.sql).toContain("ROUND(")
  })

  it("ROUND() without precision", () => {
    const q = db
      .selectFrom("users")
      .select({ r: round(val(3.7)) })
      .toSQL()
    expect(q.sql).toContain("ROUND(")
  })

  it("CEIL()", () => {
    const q = db
      .selectFrom("users")
      .select({ c: ceil(val(3.2)) })
      .toSQL()
    expect(q.sql).toContain("CEIL(")
  })

  it("FLOOR()", () => {
    const q = db
      .selectFrom("users")
      .select({ f: floor(val(3.7)) })
      .toSQL()
    expect(q.sql).toContain("FLOOR(")
  })
})

describe("Conditional functions", () => {
  it("NULLIF()", () => {
    const q = db
      .selectFrom("users")
      .select({ n: nullif(val(0), val(0)) })
      .toSQL()
    expect(q.sql).toContain("NULLIF(")
  })

  it("GREATEST()", () => {
    const q = db
      .selectFrom("users")
      .select({ g: greatest(val(1), val(2), val(3)) })
      .toSQL()
    expect(q.sql).toContain("GREATEST(")
  })

  it("LEAST()", () => {
    const q = db
      .selectFrom("users")
      .select({ l: least(val(1), val(2), val(3)) })
      .toSQL()
    expect(q.sql).toContain("LEAST(")
  })
})
