import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { avg, sum } from "../../src/pg.ts"
import { val } from "../../src/query/expression.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      orders: {
        id: serial().primaryKey(),
        amount: integer().notNull(),
        category: text().notNull(),
      },
    },
  }),
})

describe("SUM(DISTINCT) and AVG(DISTINCT)", () => {
  it("SUM(DISTINCT expr)", () => {
    const q = db
      .selectFrom("orders")
      .select({ unique_sum: sum(val(100), { distinct: true }) })
      .toSQL()
    expect(q.sql).toContain("SUM(DISTINCT")
  })

  it("AVG(DISTINCT expr)", () => {
    const q = db
      .selectFrom("orders")
      .select({ unique_avg: avg(val(50), { distinct: true }) })
      .toSQL()
    expect(q.sql).toContain("AVG(DISTINCT")
  })
})
