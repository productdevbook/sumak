import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { count, sum } from "../../src/pg.ts"
import { val } from "../../src/query/expression.ts"
import { boolean, integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      orders: {
        id: serial().primaryKey(),
        status: text().notNull(),
        total: integer().notNull(),
        active: boolean().defaultTo(true),
      },
    },
  }),
})

describe("Aggregate FILTER (WHERE)", () => {
  it("COUNT(*) FILTER (WHERE ...)", () => {
    const q = db
      .selectFrom("orders")
      .select({ active_count: count().filter(val(true)) })
      .toSQL()
    expect(q.sql).toContain("COUNT(*) FILTER (WHERE")
  })

  it("COUNT(DISTINCT) FILTER (WHERE ...)", () => {
    const q = db
      .selectFrom("orders")
      .select({ unique_active: count(val("test"), { distinct: true }).filter(val(true)) })
      .toSQL()
    expect(q.sql).toContain("COUNT(DISTINCT")
    expect(q.sql).toContain("FILTER (WHERE")
  })

  it("SUM with FILTER", () => {
    const q = db
      .selectFrom("orders")
      .select({ active_total: sum(val(100)).filter(val(true)) })
      .toSQL()
    expect(q.sql).toContain("SUM(")
    expect(q.sql).toContain("FILTER (WHERE")
  })

  it("no FILTER when not used", () => {
    const q = db.selectFrom("orders").select({ total_count: count() }).toSQL()
    expect(q.sql).not.toContain("FILTER")
  })
})
