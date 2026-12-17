import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { val } from "../../src/query/expression.ts"
import { integer, serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      orders: {
        id: serial().primaryKey(),
        price: integer().notNull(),
        qty: integer().notNull(),
      },
    },
  }),
})

describe("Arithmetic operators", () => {
  it("add: a + b", () => {
    const q = db
      .selectFrom("orders")
      .select({ total: val(10).add(5) })
      .toSQL()
    expect(q.sql).toContain("($1 + $2)")
    expect(q.params).toEqual([10, 5])
  })

  it("sub: a - b", () => {
    const q = db
      .selectFrom("orders")
      .select({ diff: val(10).sub(3) })
      .toSQL()
    expect(q.sql).toContain("($1 - $2)")
    expect(q.params).toEqual([10, 3])
  })

  it("mul: a * b", () => {
    const q = db
      .selectFrom("orders")
      .select({ product: val(4).mul(5) })
      .toSQL()
    expect(q.sql).toContain("($1 * $2)")
    expect(q.params).toEqual([4, 5])
  })

  it("div: a / b", () => {
    const q = db
      .selectFrom("orders")
      .select({ quotient: val(10).div(2) })
      .toSQL()
    expect(q.sql).toContain("($1 / $2)")
    expect(q.params).toEqual([10, 2])
  })

  it("mod: a % b", () => {
    const q = db
      .selectFrom("orders")
      .select({ remainder: val(10).mod(3) })
      .toSQL()
    expect(q.sql).toContain("($1 % $2)")
    expect(q.params).toEqual([10, 3])
  })

  it("nested arithmetic", () => {
    const q = db
      .selectFrom("orders")
      .select({ result: val(2).mul(3).add(1) })
      .toSQL()
    expect(q.sql).toContain("(($1 * $2) + $3)")
    expect(q.params).toEqual([2, 3, 1])
  })
})
