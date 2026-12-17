import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { arrayAgg, count, stringAgg } from "../../src/pg.ts"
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

describe("STRING_AGG", () => {
  it("basic STRING_AGG", () => {
    const q = db
      .selectFrom("users")
      .select({ names: stringAgg(val("test"), ", ") })
      .toSQL()
    expect(q.sql).toContain("STRING_AGG(")
    expect(q.sql).toContain("', '")
  })

  it("STRING_AGG with ORDER BY", () => {
    const q = db
      .selectFrom("users")
      .select({ names: stringAgg(val("test"), ", ").orderBy(val("test").asc()) })
      .toSQL()
    expect(q.sql).toContain("STRING_AGG(")
    expect(q.sql).toContain("ORDER BY")
  })
})

describe("ARRAY_AGG", () => {
  it("basic ARRAY_AGG", () => {
    const q = db
      .selectFrom("users")
      .select({ ids: arrayAgg(val(1)) })
      .toSQL()
    expect(q.sql).toContain("ARRAY_AGG(")
  })

  it("ARRAY_AGG with ORDER BY", () => {
    const q = db
      .selectFrom("users")
      .select({ ids: arrayAgg(val(1)).orderBy(val(1).desc()) })
      .toSQL()
    expect(q.sql).toContain("ARRAY_AGG(")
    expect(q.sql).toContain("ORDER BY")
    expect(q.sql).toContain("DESC")
  })
})

describe("ORDER BY on an existing aggregate", () => {
  it("attach ORDER BY to existing aggregate", () => {
    const q = db
      .selectFrom("users")
      .select({ cnt: count().orderBy(val(1).desc()) })
      .toSQL()
    expect(q.sql).toContain("COUNT(")
    expect(q.sql).toContain("ORDER BY")
  })
})
