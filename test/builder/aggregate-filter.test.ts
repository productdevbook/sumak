import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { count, sum } from "../../src/pg.ts"
import { val, column } from "../../src/query/expression.ts"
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

describe("FILTER (WHERE …) aggregate on MySQL & MSSQL", () => {
  it("MySQL FILTER becomes a CASE in the argument", () => {
    const db = sumak({
      dialect: mysqlDialect(),
      schema: defineSchema({
        tables: {
          users: { id: serial().primaryKey(), age: serial() },
        },
      }),
    })
    expect(
      db
        .selectFrom("users")
        .select({ adults: count().filter(column<number>("age").gt(18)) })
        .toSQL().sql,
    ).toBe("SELECT COUNT(CASE WHEN (`age` > ?) THEN 1 END) AS `adults` FROM `users`")
  })

  it("MSSQL FILTER becomes a CASE in the argument", () => {
    const db = sumak({
      dialect: mssqlDialect(),
      schema: defineSchema({
        tables: {
          users: { id: serial().primaryKey(), age: serial() },
        },
      }),
    })
    expect(
      db
        .selectFrom("users")
        .select({ adults: count().filter(column<number>("age").gt(18)) })
        .toSQL().sql,
    ).toBe("SELECT COUNT(CASE WHEN ([age] > @p0) THEN 1 END) AS [adults] FROM [users]")
  })

  it("PG FILTER still works (PG supports it natively)", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey(), age: serial() } } }),
    })
    const r = db
      .selectFrom("users")
      .select({ adults: count().filter(column<number>("age").gt(18)) })
      .toSQL()
    expect(r.sql).toContain("FILTER (WHERE")
  })
})
