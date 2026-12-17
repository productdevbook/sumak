import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      products: {
        id: serial().primaryKey(),
        name: text().notNull(),
        price: integer().notNull(),
        cost: integer().notNull(),
      },
    },
  }),
})

describe("Column-to-column comparisons", () => {
  it("eq", () => {
    const q = db
      .selectFrom("products")
      .select("id")
      .where(({ products }) => products.price.eq(products.cost))
      .toSQL()
    expect(q.sql).toContain('"price" = "cost"')
  })

  it("neq", () => {
    const q = db
      .selectFrom("products")
      .select("id")
      .where(({ products }) => products.price.neq(products.cost))
      .toSQL()
    expect(q.sql).toContain('"price" != "cost"')
  })

  it("gt", () => {
    const q = db
      .selectFrom("products")
      .select("id")
      .where(({ products }) => products.price.gt(products.cost))
      .toSQL()
    expect(q.sql).toContain('"price" > "cost"')
  })

  it("lt", () => {
    const q = db
      .selectFrom("products")
      .select("id")
      .where(({ products }) => products.price.lt(products.cost))
      .toSQL()
    expect(q.sql).toContain('"price" < "cost"')
  })

  it("gte", () => {
    const q = db
      .selectFrom("products")
      .select("id")
      .where(({ products }) => products.price.gte(products.cost))
      .toSQL()
    expect(q.sql).toContain('"price" >= "cost"')
  })

  it("lte", () => {
    const q = db
      .selectFrom("products")
      .select("id")
      .where(({ products }) => products.price.lte(products.cost))
      .toSQL()
    expect(q.sql).toContain('"price" <= "cost"')
  })
})

describe("Multi-row insert", () => {
  it("inserts multiple rows", () => {
    const q = db
      .insertInto("products")
      .values([
        { name: "A", price: 10, cost: 5 },
        { name: "B", price: 20, cost: 10 },
        { name: "C", price: 30, cost: 15 },
      ])
      .toSQL()
    expect(q.sql).toContain("VALUES")
    expect(q.params).toHaveLength(9)
  })

  it("single row in an array", () => {
    const q = db
      .insertInto("products")
      .values([{ name: "A", price: 10, cost: 5 }])
      .toSQL()
    expect(q.params).toHaveLength(3)
  })
})
