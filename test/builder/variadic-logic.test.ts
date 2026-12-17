import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { and, or, val } from "../../src/query/expression.ts"
import { sql } from "../../src/query/sql.ts"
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
        age: integer(),
        score: integer(),
      },
    },
  }),
})

describe("Variadic and()", () => {
  it("two args (backward compat)", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => and(users.age.gt(18), users.score.gt(50)))
      .toSQL()
    expect(q.sql).toContain("AND")
  })

  it("three args", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => and(users.id.gt(0), users.age.gt(18), users.score.gt(50)))
      .toSQL()
    // Should produce (id > 0 AND age > 18) AND score > 50
    const andCount = (q.sql.match(/AND/g) || []).length
    expect(andCount).toBe(2)
  })

  it("single arg returns itself", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => and(users.age.gt(18)))
      .toSQL()
    expect(q.sql).toContain(">")
    expect(q.sql).not.toContain("AND")
  })
})

describe("Variadic or()", () => {
  it("two args (backward compat)", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => or(users.name.eq("Alice"), users.age.gt(30)))
      .toSQL()
    expect(q.sql).toContain("OR")
  })

  it("three args", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => or(users.id.eq(1), users.name.eq("Bob"), users.age.gt(65)))
      .toSQL()
    const orCount = (q.sql.match(/OR/g) || []).length
    expect(orCount).toBe(2)
  })
})

describe("gte / lte with an expression", () => {
  it("gte", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.age.gte(val(18)))
      .toSQL()
    expect(q.sql).toContain(">=")
  })

  it("lte", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.age.lte(val(65)))
      .toSQL()
    expect(q.sql).toContain("<=")
  })
})

describe("sql template as a raw expression", () => {
  it("raw SQL in WHERE", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(() => sql<boolean>`age > 18`)
      .toSQL()
    expect(q.sql).toContain("age > 18")
  })

  it("raw SQL in select", () => {
    const q = db
      .selectFrom("users")
      .select({ year: sql<number>`EXTRACT(YEAR FROM created_at)` })
      .toSQL()
    expect(q.sql).toContain("EXTRACT(YEAR FROM created_at)")
    expect(q.sql).toContain('"year"')
  })

  it("raw SQL with params", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(() => sql<boolean>`age > ${18}`)
      .toSQL()
    expect(q.sql).toContain("age > $1")
    expect(q.params).toContain(18)
  })
})
