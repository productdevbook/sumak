import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { val } from "../../src/query/expression.ts"
import { integer, serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({ tables: { users: { id: serial().primaryKey(), age: integer() } } }),
})

describe("a NULL operand of a comparison", () => {
  it.each(["eq", "neq", "gt", "gte", "lt", "lte"] as const)("%s(null) throws", (method) => {
    expect(() =>
      db.selectFrom("users").where(({ users }) => users.age[method](null as never)),
    ).toThrow(/compares with NULL/)
  })

  it.each(["eq", "neq", "gt", "gte", "lt", "lte"] as const)("%s(val(null)) throws", (method) => {
    expect(() =>
      db.selectFrom("users").where(({ users }) => users.age[method](val(null) as never)),
    ).toThrow(/compares with NULL/)
  })

  it("a nullable column on the right is still a comparison", () => {
    const q = db
      .selectFrom("users")
      .where(({ users }) => users.age.eq(users.id))
      .toSQL()
    expect(q.sql).toBe('SELECT * FROM "users" WHERE ("age" = "id")')
  })
})
