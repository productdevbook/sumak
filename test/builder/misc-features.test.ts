import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { val } from "../../src/query/expression.ts"
import { count } from "../../src/query/functions-pg.ts"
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
        score: integer(),
      },
    },
  }),
})

describe("Col expression comparisons", () => {
  it("eqExpr", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.age.eq(val(25)))
      .toSQL()
    expect(q.sql).toContain("=")
    expect(q.params).toContain(25)
  })

  it("neqExpr", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.age.neq(val(0)))
      .toSQL()
    expect(q.sql).toContain("!=")
  })

  it("gtExpr", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.age.gt(val(18)))
      .toSQL()
    expect(q.sql).toContain(">")
  })

  it("ltExpr", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.score.lt(val(100)))
      .toSQL()
    expect(q.sql).toContain("<")
  })
})

describe("neg() unary minus", () => {
  it("negates expression", () => {
    const q = db
      .selectFrom("users")
      .select({ negative: val(42).neg() })
      .toSQL()
    expect(q.sql).toContain("(- $1)")
    expect(q.params).toEqual([42])
  })
})

describe("GROUPS frame kind", () => {
  it("GROUPS BETWEEN in window function", () => {
    const q = db
      .selectFrom("users")
      .select(({ users }) => ({
        cnt: count().over({
          orderBy: [users.id.asc()],
          frame: {
            kind: "GROUPS",
            start: { type: "unbounded_preceding" },
            end: { type: "current_row" },
          },
        }),
      }))
      .toSQL()
    expect(q.sql).toContain("GROUPS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW")
  })
})
