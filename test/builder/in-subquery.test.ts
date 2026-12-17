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
        dept_id: integer(),
      },
      departments: {
        id: serial().primaryKey(),
        name: text().notNull(),
      },
    },
  }),
})

describe("IN subquery", () => {
  it("WHERE id IN (SELECT ...)", () => {
    const sub = db.selectFrom("departments").select("id")
    const q = db
      .selectFrom("users")
      .select("id", "name")
      .where(({ users }) => users.dept_id.in(sub))
      .toSQL()
    expect(q.sql).toContain("IN (SELECT")
    expect(q.sql).not.toContain("NOT IN")
  })

  it("WHERE id NOT IN (SELECT ...)", () => {
    const sub = db.selectFrom("departments").select("id")
    const q = db
      .selectFrom("users")
      .select("id", "name")
      .where(({ users }) => users.dept_id.in(sub, { negate: true }))
      .toSQL()
    expect(q.sql).toContain("NOT IN (SELECT")
  })

  it("subquery with WHERE clause", () => {
    const sub = db
      .selectFrom("departments")
      .select("id")
      .where(({ departments }) => departments.name.eq("Engineering"))
    const q = db
      .selectFrom("users")
      .select("id", "name")
      .where(({ users }) => users.dept_id.in(sub))
      .toSQL()
    expect(q.sql).toContain("IN (SELECT")
    expect(q.params).toContain("Engineering")
  })
})
