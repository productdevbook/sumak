import { describe, expect, it } from "vitest"

import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

describe("DELETE with USING", () => {
  const db = sumak({
    dialect: pgDialect(),
    schema: defineSchema({
      tables: {
        orders: { id: serial().primaryKey(), user_id: integer().notNull() },
        users: { id: serial().primaryKey(), name: text().notNull() },
      },
    }),
  })

  it("using()", () => {
    const q = db
      .deleteFrom("orders")
      .using("users")
      .where(({ orders, users }) => orders.id.eq(users.id))
      .toSQL()
    expect(q.sql).toContain("USING")
    expect(q.sql).toContain("WHERE")
  })
})

describe("DELETE with JOIN", () => {
  const db = sumak({
    dialect: mysqlDialect(),
    schema: defineSchema({
      tables: {
        orders: { id: serial().primaryKey(), user_id: integer().notNull() },
        users: { id: serial().primaryKey(), name: text().notNull() },
      },
    }),
  })

  it("innerJoin()", () => {
    const q = db
      .deleteFrom("orders")
      .innerJoin("users", ({ orders, users }) => orders.user_id.eq(users.id))
      .where(({ orders }) => orders.id.eq(1))
      .toSQL()
    expect(q.sql).toContain("INNER JOIN")
  })
})

describe("UPDATE with JOIN", () => {
  const db = sumak({
    dialect: mysqlDialect(),
    schema: defineSchema({
      tables: {
        orders: { id: serial().primaryKey(), total: integer(), user_id: integer().notNull() },
        users: { id: serial().primaryKey(), name: text().notNull() },
      },
    }),
  })

  it("innerJoin()", () => {
    const q = db
      .update("orders")
      .set({ total: 0 })
      .innerJoin("users", ({ orders, users }) => orders.user_id.eq(users.id))
      .allRows()
      .toSQL()
    expect(q.sql).toContain("INNER JOIN")
  })

  it("leftJoin()", () => {
    const q = db
      .update("orders")
      .set({ total: 0 })
      .leftJoin("users", ({ orders, users }) => orders.user_id.eq(users.id))
      .allRows()
      .toSQL()
    expect(q.sql).toContain("LEFT JOIN")
  })
})

describe("CROSS JOIN LATERAL", () => {
  const db = sumak({
    dialect: pgDialect(),
    schema: defineSchema({
      tables: {
        users: { id: serial().primaryKey(), name: text().notNull() },
        posts: { id: serial().primaryKey(), user_id: integer().notNull() },
      },
    }),
  })

  it("crossJoinLateral builds a lateral CROSS join", () => {
    const sub = db.selectFrom("posts").select("id")
    const node = db
      .selectFrom("users")
      .crossJoinLateral(() => sub.as("p"))
      .build()
    expect(node.joins[0]!.lateral).toBe(true)
    expect(node.joins[0]!.joinType).toBe("CROSS")
  })

  it("prints CROSS JOIN LATERAL", () => {
    const sub = db.selectFrom("posts").select("id")
    const q = db
      .selectFrom("users")
      .crossJoinLateral(() => sub.as("p"))
      .toSQL()
    expect(q.sql).toContain("CROSS JOIN LATERAL")
  })
})
