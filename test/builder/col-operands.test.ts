import { describe, expect, it } from "vitest"

import { add, coalesce, Col, mul, sqlFn, val } from "../../src/builder/eb.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { op } from "../../src/ns/op.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  tables: {
    orders: { id: serial().primaryKey(), price: integer().notNull(), qty: integer().notNull() },
    users: { id: serial().primaryKey(), name: text() },
  },
})

describe("Col as an operand of eb helpers", () => {
  it("op.mul(Col, Col)", () => {
    const q = db
      .selectFrom("orders")
      .select({ total: op.mul(new Col("price"), new Col("qty")) })
      .toSQL()
    expect(q.sql).toBe('SELECT ("price" * "qty") AS "total" FROM "orders"')
  })

  it("op.add(Col, val)", () => {
    const q = db
      .selectFrom("orders")
      .select({ adjusted: op.add(new Col("price"), val(10)) })
      .toSQL()
    expect(q.sql).toBe('SELECT ("price" + 10) AS "adjusted" FROM "orders"')
  })

  it("coalesce(Col, val)", () => {
    const q = db
      .selectFrom("users")
      .select({ displayName: coalesce(new Col("name"), val("x")) })
      .toSQL()
    expect(q.sql).toBe('SELECT COALESCE("name", \'x\') AS "displayName" FROM "users"')
  })

  it("the free functions agree with op.*", () => {
    const a = db
      .selectFrom("orders")
      .select({ t: mul(new Col("price"), new Col("qty")) })
      .toSQL()
    const b = db
      .selectFrom("orders")
      .select({ t: add(new Col("price"), new Col("qty")) })
      .toSQL()
    expect(a.sql).toContain('("price" * "qty")')
    expect(b.sql).toContain('("price" + "qty")')
  })

  it("sqlFn accepts a Col", () => {
    const q = db
      .selectFrom("users")
      .select({ n: sqlFn("lower", new Col("name")) })
      .toSQL()
    expect(q.sql).toContain('lower("name")')
  })
})
