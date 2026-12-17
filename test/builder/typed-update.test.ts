import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { boolean, integer, serial, text } from "../../src/schema/column.ts"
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
        active: boolean().defaultTo(true),
      },
      posts: {
        id: serial().primaryKey(),
        title: text().notNull(),
        userId: integer(),
      },
      orders: {
        id: serial().primaryKey(),
        userId: integer(),
      },
    },
  }),
})

describe("UpdateBuilder", () => {
  it("updates with SET and WHERE callback", () => {
    const q = db
      .update("users")
      .set({ name: "Bob" })
      .where(({ users }) => users.id.eq(1))
    const result = q.toSQL()
    expect(result.sql).toContain("UPDATE")
    expect(result.sql).toContain("SET")
    expect(result.sql).toContain("WHERE")
  })

  it("updates multiple columns", () => {
    const q = db.update("users").set({ name: "Bob", active: false }).allRows()
    const result = q.toSQL()
    expect(result.sql).toContain('"name"')
    expect(result.sql).toContain('"active"')
  })

  it("updates with RETURNING *", () => {
    const q = db.update("users").set({ name: "Bob" }).allRows().returningAll()
    expect(q.toSQL().sql).toContain("RETURNING *")
  })

  it("updates with RETURNING specific columns", () => {
    const q = db.update("users").set({ name: "Bob" }).allRows().returning("id", "name")
    expect(q.toSQL().sql).toContain("RETURNING")
  })

  it("updates with FROM clause", () => {
    const q = db
      .update("users")
      .set({ name: "Bob" })
      .from("posts")
      .where(({ users }) => users.id.eq(1))
    const result = q.toSQL()
    expect(result.sql).toContain("FROM")
    expect(result.sql).toContain('"posts"')
  })

  it("UPDATE … SET … FROM … JOIN … WHERE — FROM precedes JOINs (PG)", () => {
    // Regression: PG UPDATE requires FROM before any JOINs. Previously the
    // printer emitted `UPDATE t SET … INNER JOIN … FROM …` which is
    // syntactically invalid.
    const q = db
      .update("users")
      .set({ name: "Bob" })
      .from("posts")
      .innerJoin("orders", ({ orders, posts }) => orders.userId.eq(posts.userId))
      .where(({ users }) => users.id.eq(1))
    const sql = q.toSQL().sql
    const fromIdx = sql.indexOf("FROM")
    const joinIdx = sql.indexOf("INNER JOIN")
    expect(fromIdx).toBeGreaterThan(-1)
    expect(joinIdx).toBeGreaterThan(-1)
    expect(fromIdx).toBeLessThan(joinIdx)
  })

  it("updates with CTE (WITH)", () => {
    const cteQuery = db.selectFrom("users").select("id")
    const q = db.update("users").with("target", cteQuery).set({ active: false }).allRows()
    const result = q.toSQL()
    expect(result.sql).toContain("WITH")
    expect(result.sql).toContain('"target"')
    expect(result.sql).toContain("UPDATE")
  })

  it("accepts a SelectBuilder directly in .with(), no manual .build()", () => {
    const cteBuilder = db.selectFrom("users").select("id")
    const q = db.update("users").with("target", cteBuilder).set({ active: false }).allRows()
    const result = q.toSQL()
    expect(result.sql).toContain("WITH")
    expect(result.sql).toContain('"target"')
  })
})
