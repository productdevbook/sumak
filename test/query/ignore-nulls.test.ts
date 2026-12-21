import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { firstValue, lag, lastValue, lead, nthValue, sum } from "../../src/query/functions.ts"
import { makeRoot } from "./functions-fixture.ts"

const HINT = "Filter the NULLs in a subquery, or order so they sort last."

const print = (dialect: Dialect, build: typeof lastValue = lastValue) =>
  makeRoot(dialect)
    .selectFrom("events")
    .select(({ events: e }) => ({
      x: build(e.score)
        .ignoreNulls()
        .over({ orderBy: [e.id.asc()] }),
    }))
    .toSQL().sql

describe("ignoreNulls()", () => {
  it("prints between the call and OVER on PostgreSQL 19 and SQL Server 2022", () => {
    expect(print(pgDialect({ version: 19 }))).toBe(
      'SELECT LAST_VALUE("score") IGNORE NULLS OVER (ORDER BY "id" ASC) AS "x" FROM "events"',
    )
    expect(print(mssqlDialect({ version: 2022 }))).toBe(
      "SELECT LAST_VALUE([score]) IGNORE NULLS OVER (ORDER BY [id] ASC) AS [x] FROM [events]",
    )
  })

  it("applies to the five value functions", () => {
    const pg = pgDialect({ version: 19 })
    const second = ((x: never) => nthValue(x, 2)) as never
    expect(print(pg, lag as never)).toContain('LAG("score") IGNORE NULLS OVER')
    expect(print(pg, lead as never)).toContain('LEAD("score") IGNORE NULLS OVER')
    expect(print(pg, firstValue as never)).toContain('FIRST_VALUE("score") IGNORE NULLS OVER')
    expect(print(pg, second)).toContain('NTH_VALUE("score", 2) IGNORE NULLS OVER')
  })

  it.each([
    ["pg 18", pgDialect({ version: 18 })],
    ["mysql", mysqlDialect()],
    ["mariadb", mysqlDialect({ flavor: "mariadb" })],
    ["sqlite", sqliteDialect()],
    ["mssql 2019", mssqlDialect({ version: 2019 })],
  ])("%s throws with the rewrite", (_name, dialect) => {
    expect(() => print(dialect as Dialect)).toThrow(UnsupportedDialectFeatureError)
    expect(() => print(dialect as Dialect)).toThrow(HINT)
  })

  it("refuses any other function, and a call after over()", () => {
    makeRoot(pgDialect({ version: 19 }))
      .selectFrom("events")
      .select(({ events: e }) => {
        expect(() => sum(e.score).ignoreNulls()).toThrow(/lag\(\), lead\(\)/)
        expect(() => lag(e.score).over({}).ignoreNulls()).toThrow(/function call/)
        return { id: e.id }
      })
  })

  it("leaves the default output as it was", () => {
    const sql = makeRoot(mysqlDialect())
      .selectFrom("events")
      .select(({ events: e }) => ({ x: lastValue(e.score).over({ orderBy: [e.id.asc()] }) }))
      .toSQL().sql
    expect(sql).toBe("SELECT LAST_VALUE(`score`) OVER (ORDER BY `id` ASC) AS `x` FROM `events`")
  })
})
