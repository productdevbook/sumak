import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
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

describe("Pattern matching operators", () => {
  it("LIKE", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.name.like("%alice%"))
      .toSQL()
    expect(q.sql).toContain("LIKE")
  })

  it("NOT LIKE", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.name.like("%bob%", { negate: true }))
      .toSQL()
    expect(q.sql).toContain("NOT LIKE")
  })

  it("ILIKE (PG)", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.name.like("%alice%", { insensitive: true }))
      .toSQL()
    expect(q.sql).toContain("ILIKE")
  })

  it("NOT ILIKE (PG)", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.email.like("%spam%", { negate: true, insensitive: true }))
      .toSQL()
    expect(q.sql).toContain("NOT ILIKE")
  })
})

describe("NOT BETWEEN", () => {
  it("NOT BETWEEN", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.age.between(18, 65, { negate: true }))
      .toSQL()
    expect(q.sql).toContain("NOT BETWEEN")
  })
})

describe("BETWEEN SYMMETRIC", () => {
  it("BETWEEN SYMMETRIC", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.age.between(65, 18, { symmetric: true }))
      .toSQL()
    expect(q.sql).toContain("BETWEEN SYMMETRIC")
  })
})
