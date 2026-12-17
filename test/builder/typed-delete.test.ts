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
    },
  }),
})

describe("DeleteBuilder", () => {
  it("deletes with WHERE callback", () => {
    const q = db.deleteFrom("users").where(({ users }) => users.id.eq(1))
    const result = q.toSQL()
    expect(result.sql).toContain('DELETE FROM "users"')
    expect(result.sql).toContain("WHERE")
    expect(result.params).toEqual([1])
  })

  it("deletes with RETURNING *", () => {
    const q = db
      .deleteFrom("users")
      .where(({ users }) => users.active.eq(false))
      .returningAll()
    expect(q.toSQL().sql).toContain("RETURNING *")
  })

  it("deletes with RETURNING specific columns", () => {
    const q = db
      .deleteFrom("users")
      .where(({ users }) => users.id.eq(1))
      .returning("id")
    const result = q.toSQL()
    expect(result.sql).toContain("RETURNING")
    expect(result.sql).toContain('"id"')
  })

  it("deletes with CTE (WITH)", () => {
    const cteQuery = db.selectFrom("users").select("id")
    const q = db
      .deleteFrom("users")
      .with("to_delete", cteQuery)
      .where(({ users }) => users.id.eq(1))
    const result = q.toSQL()
    expect(result.sql).toContain("WITH")
    expect(result.sql).toContain('"to_delete"')
    expect(result.sql).toContain("DELETE FROM")
  })
})
