import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { count, lower } from "../../src/pg.ts"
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
        dept: text().notNull(),
        age: integer(),
      },
    },
  }),
})

describe("orderBy with Expression", () => {
  it("orderBy with string column (existing)", () => {
    const q = db.selectFrom("users").select("id", "name").orderBy("name").toSQL()
    expect(q.sql).toContain("ORDER BY")
    expect(q.sql).toContain('"name"')
  })

  it("orderBy with Expression", () => {
    const q = db
      .selectFrom("users")
      .select("id", "name")
      .orderBy(() => lower(val("test")), "DESC")
      .toSQL()
    expect(q.sql).toContain("ORDER BY")
    expect(q.sql).toContain("LOWER(")
    expect(q.sql).toContain("DESC")
  })

  it("mixed orderBy: column + expression", () => {
    const q = db
      .selectFrom("users")
      .select("id", "name")
      .orderBy("id")
      .orderBy(() => lower(val("test")), "ASC")
      .toSQL()
    expect(q.sql).toContain("ORDER BY")
    expect(q.sql).toContain('"id"')
    expect(q.sql).toContain("LOWER(")
  })
})

describe("groupBy with Expression", () => {
  it("groupBy with string column (existing)", () => {
    const q = db.selectFrom("users").select("dept").select({ cnt: count() }).groupBy("dept").toSQL()
    expect(q.sql).toContain("GROUP BY")
    expect(q.sql).toContain('"dept"')
  })

  it("groupBy with Expression", () => {
    const q = db
      .selectFrom("users")
      .selectAll()
      .groupBy(() => lower(val("test")))
      .toSQL()
    expect(q.sql).toContain("GROUP BY")
    expect(q.sql).toContain("LOWER(")
  })

  it("mixed groupBy: column + expression", () => {
    const q = db
      .selectFrom("users")
      .selectAll()
      .groupBy("dept")
      .groupBy(() => lower(val("test")))
      .toSQL()
    expect(q.sql).toContain("GROUP BY")
    expect(q.sql).toContain('"dept"')
    expect(q.sql).toContain("LOWER(")
  })
})
