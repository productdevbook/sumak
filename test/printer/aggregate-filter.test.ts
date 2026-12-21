import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { bitAnd as myBitAnd, jsonAgg as myJsonAgg } from "../../src/mysql.ts"
import { avg, count, max, min, stddev, sqlFn, stringAgg, sum, variance } from "../../src/pg.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: { t: { id: integer().notNull(), g: integer(), x: integer(), s: text() } },
})
const dbs = {
  pg: sumak({ dialect: pgDialect(), schema }),
  mysql: sumak({ dialect: mysqlDialect(), schema }),
  mariadb: sumak({ dialect: mysqlDialect({ flavor: "mariadb", version: "10.11" }), schema }),
  sqlite: sumak({ dialect: sqliteDialect(), schema }),
  mssql: sumak({ dialect: mssqlDialect(), schema }),
}
type Engine = keyof typeof dbs
const compile = (engine: Engine, query: (db: any) => any) => query(dbs[engine]).toSQL()

const emulating = ["mysql", "mariadb", "mssql"] as const
const one = (engine: Engine, value: (t: any) => any) =>
  compile(engine, (db) => db.selectFrom("t").select(({ t }: any) => ({ v: value(t) })))

describe("aggregate FILTER", () => {
  it("stays FILTER on pg and sqlite", () => {
    expect(one("pg", (t) => count().filter(t.x.gt(1))).sql).toBe(
      'SELECT COUNT(*) FILTER (WHERE ("x" > $1)) AS "v" FROM "t"',
    )
    expect(one("sqlite", (t) => count().filter(t.x.gt(1))).sql).toBe(
      'SELECT COUNT(*) FILTER (WHERE ("x" > ?)) AS "v" FROM "t"',
    )
  })

  it("becomes a CASE in the argument, with the parameters in printed order", () => {
    const total = (t: any) => sum(t.x.add(2)).filter(t.g.eq(1))
    for (const engine of ["mysql", "mariadb"] as const) {
      expect(one(engine, (t) => count().filter(t.x.gt(1)))).toMatchObject({
        sql: "SELECT COUNT(CASE WHEN (`x` > ?) THEN 1 END) AS `v` FROM `t`",
        params: [1],
      })
      expect(one(engine, total)).toMatchObject({
        sql: "SELECT SUM(CASE WHEN (`g` = ?) THEN (`x` + ?) END) AS `v` FROM `t`",
        params: [1, 2],
      })
    }
    expect(one("mssql", (t) => count().filter(t.x.gt(1)))).toMatchObject({
      sql: "SELECT COUNT(CASE WHEN ([x] > @p0) THEN 1 END) AS [v] FROM [t]",
      params: [1],
    })
    expect(one("mssql", total)).toMatchObject({
      sql: "SELECT SUM(CASE WHEN ([g] = @p0) THEN ([x] + @p1) END) AS [v] FROM [t]",
      params: [1, 2],
    })
  })

  it("works with DISTINCT, inside OVER and on the other NULL-skipping aggregates", () => {
    const x = "CASE WHEN ([g] = @p0) THEN [x] END"
    const on = (f: (t: any) => any) => one("mssql", (t) => f(t).filter(t.g.eq(1))).sql
    expect(one("mssql", (t) => count(t.x, { distinct: true }).filter(t.g.eq(1))).sql).toBe(
      `SELECT COUNT(DISTINCT ${x}) AS [v] FROM [t]`,
    )
    expect(on((t) => avg(t.x))).toBe(`SELECT AVG(${x}) AS [v] FROM [t]`)
    expect(on((t) => min(t.x))).toBe(`SELECT MIN(${x}) AS [v] FROM [t]`)
    expect(on((t) => max(t.x))).toBe(`SELECT MAX(${x}) AS [v] FROM [t]`)
    expect(on((t) => stddev(t.x))).toBe(`SELECT STDEV(${x}) AS [v] FROM [t]`)
    expect(on((t) => variance(t.x))).toBe(`SELECT VAR(${x}) AS [v] FROM [t]`)
    expect(on((t) => stringAgg(t.s, ",").orderBy(t.id))).toBe(
      "SELECT STRING_AGG(CASE WHEN ([g] = @p0) THEN [s] END, N',') WITHIN GROUP (ORDER BY [id] ASC) AS [v] FROM [t]",
    )
    expect(
      one("mysql", (t) =>
        sum(t.x)
          .filter(t.g.eq(1))
          .over({ partitionBy: [t.g], orderBy: [t.id] }),
      ).sql,
    ).toBe(
      "SELECT SUM(CASE WHEN (`g` = ?) THEN `x` END) OVER (PARTITION BY `g` ORDER BY `id` ASC) AS `v` FROM `t`",
    )
  })

  it("refuses the aggregates that keep NULL, by name", () => {
    expect(() => one("mysql", (t) => myJsonAgg(t.x).filter(t.g.eq(1)))).toThrow(/JSON_AGG\(\)/i)
    expect(() => one("mysql", (t) => myBitAnd(t.x).filter(t.g.eq(1)))).toThrow(/BIT_AND\(\)/i)
    for (const engine of emulating) {
      expect(() =>
        compile(engine, (db) =>
          db
            .selectFrom("t")
            .select(({ t }: any) => ({ v: sqlFn("my_agg", t.x).filter(t.g.eq(1)) })),
        ),
      ).toThrow(UnsupportedDialectFeatureError)
    }
  })
})
