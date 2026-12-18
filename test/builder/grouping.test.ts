import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidExpressionError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { cube, grouping, groupingSets, rollup } from "../../src/pg.ts"
import { column as col } from "../../src/query/expression.ts"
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

  it("MySQL: ROLLUP as the only GROUP BY item prints WITH ROLLUP", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const { sql } = db
      .selectFrom("sales")
      .select("region")
      .groupBy(({ sales }) => rollup(sales.region, sales.category))
      .toSQL()
    expect(sql).toBe("SELECT `region` FROM `sales` GROUP BY `region`, `category` WITH ROLLUP")
  })

  it("MySQL: ROLLUP beside another GROUP BY item is rejected", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    expect(() =>
      db
        .selectFrom("sales")
        .select("region")
        .groupBy(({ sales }) => [rollup(sales.region), sales.category])
        .toSQL(),
    ).toThrow("ROLLUP beside other GROUP BY items")
  })

  it("MySQL: CUBE is rejected", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    expect(() =>
      db
        .selectFrom("sales")
        .select("region")
        .groupBy(({ sales }) => cube(sales.region))
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("SQLite: GROUPING SETS, CUBE and ROLLUP are all rejected", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    for (const build of [
      () => groupingSets([[col("region")]]),
      () => cube(col("region")),
      () => rollup(col("region")),
    ]) {
      expect(() =>
        db
          .selectFrom("sales")
          .select("region")
          .groupBy(() => build())
          .toSQL(),
      ).toThrow(UnsupportedDialectFeatureError)
    }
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

describe("grouping(col)", () => {
  it("prints GROUPING(col) on pg, mysql and mssql", () => {
    const pg = sumak({ dialect: pgDialect(), schema })
      .selectFrom("sales")
      .select({ flag: grouping(col("region")) })
      .groupBy("region")
      .toSQL().sql
    const mysql = sumak({ dialect: mysqlDialect(), schema })
      .selectFrom("sales")
      .select({ flag: grouping(col("region")) })
      .groupBy("region")
      .toSQL().sql
    const mssql = sumak({ dialect: mssqlDialect(), schema })
      .selectFrom("sales")
      .select({ flag: grouping(col("region")) })
      .groupBy("region")
      .toSQL().sql
    expect(pg).toBe('SELECT GROUPING("region") AS "flag" FROM "sales" GROUP BY "region"')
    expect(mysql).toBe("SELECT GROUPING(`region`) AS `flag` FROM `sales` GROUP BY `region`")
    expect(mssql).toBe("SELECT GROUPING([region]) AS [flag] FROM [sales] GROUP BY [region]")
  })

  it("is not supported on sqlite", () => {
    expect(() =>
      sumak({ dialect: sqliteDialect(), schema })
        .selectFrom("sales")
        .select({ flag: grouping(col("region")) })
        .groupBy("region")
        .toSQL(),
    ).toThrow("GROUPING is not supported in sqlite")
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
