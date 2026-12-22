import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { coalesce, count } from "../../src/pg.ts"
import { val } from "../../src/query/expression.ts"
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
        nick: text(),
        age: integer(),
      },
    },
  }),
})

describe("Variadic COALESCE", () => {
  it("two args (backward compat)", () => {
    const q = db
      .selectFrom("users")
      .select({ v: coalesce(val(null), val("default")) })
      .toSQL()
    expect(q.sql).toContain("COALESCE($1, $2)")
    expect(q.params).toEqual([null, "default"])
  })

  it("three args", () => {
    const q = db
      .selectFrom("users")
      .select({ v: coalesce(val(null), val(null), val("fallback")) })
      .toSQL()
    expect(q.sql).toContain("COALESCE($1, $2, $3)")
    expect(q.params).toEqual([null, null, "fallback"])
  })

  it("four args", () => {
    const q = db
      .selectFrom("users")
      .select({ v: coalesce(val(null), val(null), val(null), val(0)) })
      .toSQL()
    expect(q.sql).toContain("COALESCE($1::int4, $2::int4, $3::int4, $4::int4)")
    expect(q.params).toEqual([null, null, null, 0])
  })
})

describe("IS DISTINCT FROM / IS NOT DISTINCT FROM", () => {
  it("IS DISTINCT FROM", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.age.distinctFrom(null))
      .toSQL()
    expect(q.sql).toContain("IS DISTINCT FROM")
  })

  it("IS NOT DISTINCT FROM", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.age.distinctFrom(25, { negate: true }))
      .toSQL()
    expect(q.sql).toContain("IS NOT DISTINCT FROM")
  })
})

describe("$call() pipe method", () => {
  it("pipes builder through function", () => {
    const q = db
      .selectFrom("users")
      .select("id", "name")
      .$call((qb) => qb.limit(10).offset(20))
      .toSQL()
    expect(q.sql).toContain("LIMIT")
    expect(q.sql).toContain("OFFSET")
  })

  it("reusable query fragment", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .$call((qb) => qb.where(({ users }) => users.age.gt(0)))
      .toSQL()
    expect(q.sql).toContain("WHERE")
  })
})

describe("select with several aliased expressions", () => {
  it("adds multiple aliased expressions", () => {
    const q = db
      .selectFrom("users")
      .select({
        total: count(),
        greeting: val("hello"),
      })
      .toSQL()
    expect(q.sql).toContain('"total"')
    expect(q.sql).toContain('"greeting"')
    expect(q.sql).toContain("COUNT(*)")
  })
})
