import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidExpressionError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { cube, groupingSets, rollup } from "../../src/pg.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    sales: {
      id: serial().primaryKey(),
      region: text().notNull(),
      category: text().notNull(),
      amount: integer().notNull(),
    },
  },
})

describe("groupingSets / cube / rollup — SQL emission", () => {
  it("PG: GROUPING SETS renders parenthesised sets", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const { sql } = db
      .selectFrom("sales")
      .select("region", "category")
      .groupBy(({ sales }) => groupingSets([[sales.region, sales.category], [sales.region], []]))
      .toSQL()
    expect(sql).toMatch(/GROUP BY GROUPING SETS/)
    expect(sql).toMatch(/\(\s*"region"\s*,\s*"category"\s*\)/)
    expect(sql).toMatch(/\(\s*"region"\s*\)/)
    expect(sql).toMatch(/\(\s*\)/)
  })

  it("PG: CUBE(a, b) flattens to single list", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const { sql } = db
      .selectFrom("sales")
      .select("region", "category")
      .groupBy(({ sales }) => cube(sales.region, sales.category))
      .toSQL()
    expect(sql).toMatch(/GROUP BY CUBE\s*\(\s*"region"\s*,\s*"category"\s*\)/)
  })

  it("PG: ROLLUP(a, b) flattens to single list", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const { sql } = db
      .selectFrom("sales")
      .select("region")
      .groupBy(({ sales }) => rollup(sales.region, sales.category))
      .toSQL()
    expect(sql).toMatch(/GROUP BY ROLLUP\s*\(\s*"region"\s*,\s*"category"\s*\)/)
  })

  it("MySQL: GROUPING SETS is rejected at compile time", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    expect(() =>
      db
        .selectFrom("sales")
        .select("region")
        .groupBy(({ sales }) => groupingSets([[sales.region]]))
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("MySQL: ROLLUP is rejected at compile time (use WITH ROLLUP via raw SQL)", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    expect(() =>
      db
        .selectFrom("sales")
        .select("region")
        .groupBy(({ sales }) => rollup(sales.region))
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("SQLite: GROUPING SETS rejected; ROLLUP accepted", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    expect(() =>
      db
        .selectFrom("sales")
        .select("region")
        .groupBy(({ sales }) => groupingSets([[sales.region]]))
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)

    const { sql } = db
      .selectFrom("sales")
      .select("region")
      .groupBy(({ sales }) => rollup(sales.region))
      .toSQL()
    expect(sql).toMatch(/GROUP BY ROLLUP/)
  })

  it("MSSQL: all three grouping kinds accepted", () => {
    const db = sumak({ dialect: mssqlDialect(), schema })
    const { sql: s1 } = db
      .selectFrom("sales")
      .select("region")
      .groupBy(({ sales }) => cube(sales.region))
      .toSQL()
    expect(s1).toMatch(/CUBE/)

    const { sql: s2 } = db
      .selectFrom("sales")
      .select("region")
      .groupBy(({ sales }) => groupingSets([[sales.region]]))
      .toSQL()
    expect(s2).toMatch(/GROUPING SETS/)
  })
})

describe("grouping builder — input validation", () => {
  it("groupingSets([]) throws", () => {
    expect(() => groupingSets([])).toThrow(InvalidExpressionError)
  })

  it("cube() with no args throws", () => {
    expect(() => cube()).toThrow(/at least one grouping expression/)
  })

  it("rollup() with no args throws", () => {
    expect(() => rollup()).toThrow(/at least one grouping expression/)
  })
})
