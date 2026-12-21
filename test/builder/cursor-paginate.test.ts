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

describe("cursor()", () => {
  it("first page — no cursor, just LIMIT", () => {
    const q = db
      .selectFrom("users")
      .select("id", "name")
      .cursor(({ users }) => users.id, { limit: 21 })
      .toSQL()
    expect(q.sql).toContain("LIMIT $1")
    expect(q.params).toEqual([21])
    expect(q.sql).not.toContain(">")
    expect(q.sql).not.toContain("<")
  })

  it("forward pagination — after cursor", () => {
    const q = db
      .selectFrom("users")
      .select("id", "name")
      .cursor(({ users }) => users.id, { after: 42, limit: 11 })
      .toSQL()
    expect(q.sql).toContain(">")
    expect(q.sql).toContain("ORDER BY")
    expect(q.sql).toContain("ASC")
    expect(q.sql).toContain("LIMIT $2")
    expect(q.params).toEqual([42, 11])
  })

  it("backward pagination — before cursor", () => {
    const q = db
      .selectFrom("users")
      .select("id", "name")
      .cursor(({ users }) => users.id, { before: 100, limit: 11 })
      .toSQL()
    expect(q.sql).toContain("<")
    expect(q.sql).toContain("DESC")
    expect(q.sql).toContain("LIMIT $2")
    expect(q.params).toEqual([100, 11])
  })

  it("preserves existing WHERE", () => {
    const q = db
      .selectFrom("users")
      .select("id", "name")
      .where(({ users }) => users.name.eq("Alice"))
      .cursor(({ users }) => users.id, { after: 5, limit: 11 })
      .toSQL()
    expect(q.sql).toContain("AND")
    expect(q.params).toContain("Alice")
    expect(q.params).toContain(5)
  })

  it("pageSize + 1 for hasNextPage detection", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .cursor(({ users }) => users.id, { limit: 51 })
      .toSQL()
    expect(q.sql).toContain("LIMIT $1")
    expect(q.params).toEqual([51])
  })
})
