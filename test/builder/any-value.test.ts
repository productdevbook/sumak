import { describe, expect, it } from "vitest"

import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { anyValue } from "../../src/pg.ts"
import { val } from "../../src/query/expression.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    orders: {
      id: serial().primaryKey(),
      customer_id: integer().notNull(),
      city: text(),
    },
  },
})

describe("ANY_VALUE aggregate", () => {
  it("emits ANY_VALUE(expr) on PG", () => {
    const db = sumak({ dialect: pgDialect({ version: 17 }), schema })
    const q = db
      .selectFrom("orders")
      .select({ city: anyValue(val("Istanbul")) })
      .toSQL()
    expect(q.sql).toContain("ANY_VALUE(")
    expect(q.sql).toContain('AS "city"')
  })

  it("emits ANY_VALUE(expr) on MySQL", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db
      .selectFrom("orders")
      .select({ city: anyValue(val("Istanbul")) })
      .toSQL()
    expect(q.sql).toContain("ANY_VALUE(")
    expect(q.sql).toContain("AS `city`")
  })

  it("throws on SQLite, which has no ANY_VALUE", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    expect(() =>
      db
        .selectFrom("orders")
        .select({ city: anyValue(val("Istanbul")) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("composes with GROUP BY in a typical functional-dependency query", () => {
    const db = sumak({ dialect: pgDialect({ version: 17 }), schema })
    const q = db
      .selectFrom("orders")
      .select("customer_id")
      .select({ city: anyValue(val("Istanbul")) })
      .groupBy("customer_id")
      .toSQL()
    expect(q.sql).toContain("ANY_VALUE(")
    expect(q.sql).toContain("GROUP BY")
  })

  it("uppercases ANY_VALUE in the emitted SQL (STANDARD_FUNCTIONS path)", () => {
    const db = sumak({ dialect: pgDialect({ version: 17 }), schema })
    const q = db
      .selectFrom("orders")
      .select({ pick: anyValue(val(1)) })
      .toSQL()
    expect(q.sql).toMatch(/ANY_VALUE\(/)
    expect(q.sql).not.toMatch(/any_value\(/)
  })

  it("binds a raw JS value as a parameter", () => {
    const db = sumak({ dialect: pgDialect({ version: 17 }), schema })
    const q = db
      .selectFrom("orders")
      .select({ pick: anyValue(42) })
      .toSQL()
    expect(q.sql).toContain("ANY_VALUE($1::int4)")
    expect(q.params).toEqual([42])
  })
})
