import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { count } from "../../src/query/functions.ts"
import { boolean, integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      users: {
        id: serial().primaryKey(),
        name: text().notNull(),
        dept: text().notNull(),
        age: integer(),
        active: boolean().defaultTo(true),
      },
    },
  }),
})

describe("counting rows", () => {
  it("generates SELECT COUNT(*) FROM table", () => {
    const q = db.selectFrom("users").select({ n: count() }).toSQL()
    expect(q.sql).toContain("COUNT(*)")
    expect(q.sql).toContain('"users"')
  })

  it("COUNT(*) with WHERE", () => {
    const q = db
      .selectFrom("users")
      .select({ n: count() })
      .where(({ users }) => users.active.eq(true))
      .toSQL()
    expect(q.sql).toContain("COUNT(*)")
    expect(q.sql).toContain("WHERE")
  })
})

describe("HAVING with aggregate expressions", () => {
  it("HAVING with count callback", () => {
    const q = db
      .selectFrom("users")
      .select("dept")
      .select({ cnt: count() })
      .groupBy("dept")
      .having(({ users }) => users.dept.eq("engineering"))
      .toSQL()
    expect(q.sql).toContain("HAVING")
    expect(q.sql).toContain("GROUP BY")
  })

  it("HAVING with an aggregate expression", () => {
    const q = db
      .selectFrom("users")
      .select("dept")
      .select({ cnt: count() })
      .groupBy("dept")
      .having(() => count().gt(5))
      .toSQL()
    expect(q.sql).toContain("HAVING")
    expect(q.sql).toContain("COUNT(*)")
    expect(q.sql).toContain("> $1")
    expect(q.params).toContain(5)
  })
})
