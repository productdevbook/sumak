import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { jsonAgg, jsonBuildObject, toJson } from "../../src/pg.ts"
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
        age: integer(),
      },
    },
  }),
})

describe("JSON aggregate functions", () => {
  it("JSON_AGG", () => {
    const q = db
      .selectFrom("users")
      .select({ arr: jsonAgg(val("test")) })
      .toSQL()
    expect(q.sql).toContain("JSON_AGG(")
  })

  it("TO_JSON", () => {
    const q = db
      .selectFrom("users")
      .select({ j: toJson(val("hello")) })
      .toSQL()
    expect(q.sql).toContain("TO_JSON(")
  })

  it("JSON_BUILD_OBJECT", () => {
    const q = db
      .selectFrom("users")
      .select({ obj: jsonBuildObject({ name: val("Alice"), age: val(30) }) })
      .toSQL()
    expect(q.sql).toContain("JSON_BUILD_OBJECT(")
    expect(q.sql).toContain("'name'")
    expect(q.sql).toContain("'age'")
  })
})
