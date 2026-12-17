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

describe("$if() conditional query building", () => {
  it("applies transformation when condition is true", () => {
    const q = db
      .selectFrom("users")
      .select("id", "name")
      .$if(true, (qb) => qb.where(({ users }) => users.age.gt(18)))
      .toSQL()
    expect(q.sql).toContain("WHERE")
  })

  it("skips transformation when condition is false", () => {
    const q = db
      .selectFrom("users")
      .select("id", "name")
      .$if(false, (qb) => qb.where(({ users }) => users.age.gt(18)))
      .toSQL()
    expect(q.sql).not.toContain("WHERE")
  })

  it("chains multiple $if calls", () => {
    const withFilter = true
    const withOrder = false

    const q = db
      .selectFrom("users")
      .select("id", "name")
      .$if(withFilter, (qb) => qb.where(({ users }) => users.age.gt(18)))
      .$if(withOrder, (qb) => qb.orderBy("name"))
      .toSQL()
    expect(q.sql).toContain("WHERE")
    expect(q.sql).not.toContain("ORDER BY")
  })

  it("conditional ON CONFLICT on an insert via $call()", () => {
    const withConflict = true
    const q = db
      .insertInto("users")
      .values({ name: "Alice", age: 30 })
      .$call((qb) => (withConflict ? qb.onConflict(["id"]).doNothing() : qb))
      .toSQL()
    expect(q.sql).toContain("ON CONFLICT")
  })

  it("conditional WHERE on an update via $call()", () => {
    const addFilter = true
    const q = db
      .update("users")
      .set({ name: "Bob" })
      .where(({ users }) => users.id.eq(1))
      .$call((qb) => (addFilter ? qb.where(({ users }) => users.age.gt(0)) : qb))
      .toSQL()
    expect(q.sql).toContain("AND")
  })

  it("conditional WHERE on a delete via $call()", () => {
    const softFilter = false
    const q = db
      .deleteFrom("users")
      .where(({ users }) => users.id.eq(1))
      .$call((qb) => (softFilter ? qb.where(({ users }) => users.age.gt(0)) : qb))
      .toSQL()
    expect(q.sql).not.toContain("AND")
  })
})
