import { describe, expect, it } from "vitest"

import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    orders: { id: serial().primaryKey(), total: integer(), user_id: integer().notNull() },
    users: { id: serial().primaryKey(), name: text().notNull() },
  },
})

describe("DELETE ... USING (PG)", () => {
  const db = sumak({ dialect: pgDialect(), schema })

  it("DELETE USING builds a using table in the AST", () => {
    const q = db
      .deleteFrom("orders")
      .using("users")
      .where(({ orders, users }) => orders.user_id.eq(users.id))
      .build()
    expect(q.using).toBeDefined()
    expect(q.using).toMatchObject({ type: "table_ref", name: "users" })
  })

  it("DELETE USING in PG", () => {
    const q = db
      .deleteFrom("orders")
      .using("users")
      .where(({ orders, users }) => orders.user_id.eq(users.id))
      .toSQL()
    expect(q.sql).toContain("DELETE FROM")
    expect(q.sql).toContain("USING")
    expect(q.sql).toContain("WHERE")
  })
})

describe("JOIN in DELETE (MySQL pattern)", () => {
  it("DELETE with INNER JOIN", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db
      .deleteFrom("orders")
      .innerJoin("users", ({ orders, users }) => orders.user_id.eq(users.id))
      .where(({ users }) => users.name.eq("Alice"))
      .toSQL()
    // MySQL multi-table DELETE form: `DELETE t FROM t INNER JOIN u …`.
    // Target-table name precedes FROM — the bare `DELETE FROM t JOIN u` form
    // is a MySQL parse error.
    expect(q.sql).toMatch(/DELETE `orders` FROM `orders`/)
    expect(q.sql).toContain("INNER JOIN")
    expect(q.sql).toContain("WHERE")
  })
})

describe("JOIN in UPDATE (MySQL pattern)", () => {
  it("UPDATE with INNER JOIN", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db
      .update("orders")
      .set({ total: 0 })
      .innerJoin("users", ({ orders, users }) => orders.user_id.eq(users.id))
      .where(({ users }) => users.name.eq("Alice"))
      .toSQL()
    expect(q.sql).toContain("UPDATE")
    expect(q.sql).toContain("SET")
    expect(q.sql).toContain("INNER JOIN")
    expect(q.sql).toContain("WHERE")
  })

  it("UPDATE with LEFT JOIN", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db
      .update("orders")
      .set({ total: 0 })
      .leftJoin("users", ({ orders, users }) => orders.user_id.eq(users.id))
      .allRows()
      .toSQL()
    expect(q.sql).toContain("LEFT JOIN")
  })
})
