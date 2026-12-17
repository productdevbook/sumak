import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { InvalidExpressionError } from "../../src/errors.ts"
import { values } from "../../src/query/sources.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

describe("values() as a source", () => {
  const db = sumak({
    dialect: pgDialect(),
    schema: defineSchema({ tables: { stub: { id: serial().primaryKey() } } }),
  })

  it("builds a (VALUES (...)) AS alias(cols) derived table", () => {
    const seed = values("seed", [
      { id: 1, label: "one" },
      { id: 2, label: "two" },
    ])
    const { sql, params } = db.selectFrom(seed).selectAll().toSQL()
    expect(sql).toMatch(/VALUES/)
    expect(params).toEqual([1, "one", 2, "two"])
    expect(sql).toMatch(/AS "seed"/)
    expect(sql).toMatch(/"id"/)
    expect(sql).toMatch(/"label"/)
  })

  it("rejects an empty rows array", () => {
    expect(() => values("x", [] as never)).toThrow(InvalidExpressionError)
  })

  it("rejects an empty columns list", () => {
    expect(() => values("x", [{}])).toThrow(InvalidExpressionError)
  })

  it("rejects row-arity mismatch", () => {
    expect(() => values("x", [{ a: 1, b: 2 }, { a: 3 } as never])).toThrow(
      /row 1 has the columns \[a\] but the first row has \[a, b\]/,
    )
  })
})

describe("VALUES as a JOIN source", () => {
  const db = sumak({
    dialect: pgDialect(),
    schema: defineSchema({
      tables: {
        users: { id: serial().primaryKey(), name: text().notNull(), score: integer().notNull() },
      },
    }),
  })

  it("JOIN (VALUES ...) AS tiers(min_score, label) compiles", () => {
    const tiers = values("tiers", [
      { min_score: 0, label: "bronze" },
      { min_score: 100, label: "silver" },
      { min_score: 1000, label: "gold" },
    ])
    const { sql } = db.selectFrom("users").crossJoin(tiers).toSQL()
    expect(sql).toMatch(/VALUES/)
    expect(sql).toMatch(/"tiers"/)
    expect(sql).toMatch(/CROSS JOIN/)
  })
})
