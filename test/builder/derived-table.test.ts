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
        age: integer(),
      },
    },
  }),
})

describe("Subquery in FROM (derived tables)", () => {
  it("subquery as FROM source is a subquery node", () => {
    const sub = db.selectFrom("users").select("id", "name")
    const q = db.selectFrom(sub.as("u")).selectAll().build()
    expect(q.from).toBeDefined()
    expect(q.from!.type).toBe("subquery")
  })

  it("selectFrom(sub.as(alias))", () => {
    const sub = db.selectFrom("users").select("id", "name")
    const q = db.selectFrom(sub.as("u")).selectAll().toSQL()
    expect(q.sql).toContain("SELECT *")
    expect(q.sql).toContain("FROM (SELECT")
    expect(q.sql).toContain(') AS "u"')
  })

  it("derived table with WHERE", () => {
    const sub = db
      .selectFrom("users")
      .select("id", "name")
      .where(({ users }) => users.age.gt(18))
    const q = db.selectFrom(sub.as("adults")).selectAll().toSQL()
    expect(q.sql).toContain("FROM (SELECT")
    expect(q.sql).toContain("WHERE")
    expect(q.sql).toContain(') AS "adults"')
  })

  it("nested derived tables", () => {
    const inner = db.selectFrom("users").select("id")
    const outer = db.selectFrom(inner.as("i")).selectAll()
    const q = db.selectFrom(outer.as("o")).selectAll()
    expect(q.build().from!.type).toBe("subquery")
    expect(q.toSQL().sql).toContain("FROM (SELECT * FROM (SELECT")
  })
})
