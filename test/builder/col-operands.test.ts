import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { coalesce, lower } from "../../src/pg.ts"
import { column, val } from "../../src/query/expression.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      orders: { id: serial().primaryKey(), price: integer().notNull(), qty: integer().notNull() },
      users: { id: serial().primaryKey(), name: text() },
    },
  }),
})

describe("a column expression as an operand", () => {
  it("mul(column, column)", () => {
    const q = db
      .selectFrom("orders")
      .select({ total: column<number>("price").mul(column<number>("qty")) })
      .toSQL()
    expect(q.sql).toBe('SELECT ("price" * "qty") AS "total" FROM "orders"')
  })

  it("add(column, val)", () => {
    const q = db
      .selectFrom("orders")
      .select({ adjusted: column<number>("price").add(10) })
      .toSQL()
    expect(q.sql).toBe('SELECT ("price" + $1) AS "adjusted" FROM "orders"')
    expect(q.params).toEqual([10])
  })

  it("coalesce(column, val)", () => {
    const q = db
      .selectFrom("users")
      .select({ displayName: coalesce(column<string | null>("name"), val("x")) })
      .toSQL()
    expect(q.sql).toBe('SELECT COALESCE("name", $1) AS "displayName" FROM "users"')
    expect(q.params).toEqual(["x"])
  })

  it("a function accepts a column", () => {
    const q = db
      .selectFrom("users")
      .select({ n: lower(column<string>("name")) })
      .toSQL()
    expect(q.sql).toContain('LOWER("name")')
  })
})
