import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { val } from "../../src/query/expression.ts"
import { tuple } from "../../src/query/functions.ts"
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

describe("Tuple comparisons", () => {
  it("tuple as expression", () => {
    const q = db
      .selectFrom("users")
      .selectAll()
      .select({ pair: tuple(val(1), val(2)) })
      .toSQL()
    expect(q.sql).toContain("($1, $2)")
    expect(q.params).toEqual([1, 2])
  })

  it("tuple in WHERE equality", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => tuple(users.id, users.age).eq(tuple(val(1), val(25))))
      .toSQL()
    expect(q.sql).toContain('("id", "age") = ($1, $2)')
    expect(q.params).toEqual([1, 25])
  })

  it("single element tuple", () => {
    const q = db
      .selectFrom("users")
      .selectAll()
      .select({ single: tuple(val(42)) })
      .toSQL()
    expect(q.sql).toContain("($1)")
    expect(q.params).toEqual([42])
  })

  it("three element tuple", () => {
    const q = db
      .selectFrom("users")
      .selectAll()
      .select({ triple: tuple(val(1), val("a"), val(true)) })
      .toSQL()
    expect(q.sql).toContain("($1, $2, $3)")
    expect(q.params).toEqual([1, "a", true])
  })
})
