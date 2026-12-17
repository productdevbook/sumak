import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { boolean, serial, text } from "../../src/schema/column.ts"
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
      old_users: {
        name: text().notNull(),
        email: text().notNull(),
      },
    },
  }),
})

describe("InsertBuilder", () => {
  it("inserts a row with required columns", () => {
    const q = db.insertInto("users").values({ name: "Alice", email: "alice@example.com" })
    const result = q.toSQL()
    expect(result.sql).toContain("INSERT INTO")
    expect(result.sql).toContain('"users"')
    expect(result.params.length).toBeGreaterThan(0)
  })

  it("inserts a row with optional columns", () => {
    const q = db
      .insertInto("users")
      .values({ name: "Bob", email: "bob@example.com", active: false })
    const result = q.toSQL()
    expect(result.params).toContain("Bob")
    expect(result.params).toContain(false)
  })

  it("inserts with RETURNING *", () => {
    const q = db.insertInto("users").values({ name: "Alice", email: "a@b.com" }).returningAll()
    expect(q.toSQL().sql).toContain("RETURNING *")
  })

  it("inserts with RETURNING specific columns", () => {
    const q = db
      .insertInto("users")
      .values({ name: "Alice", email: "a@b.com" })
      .returning("id", "name")
    const result = q.toSQL()
    expect(result.sql).toContain("RETURNING")
    expect(result.sql).toContain('"id"')
  })

  it("inserts with ON CONFLICT DO NOTHING", () => {
    const q = db
      .insertInto("users")
      .values({ name: "Alice", email: "a@b.com" })
      .onConflict(["email"])
      .doNothing()
    expect(q.toSQL().sql).toContain("DO NOTHING")
  })

  it("inserts with CTE (WITH)", () => {
    const cteQuery = db.selectFrom("old_users").select("name", "email")
    const q = db
      .insertInto("users")
      .with("source", cteQuery)
      .values({ name: "Alice", email: "a@b.com" })
    const result = q.toSQL()
    expect(result.sql).toContain("WITH")
    expect(result.sql).toContain('"source"')
    expect(result.sql).toContain("INSERT INTO")
  })
})
