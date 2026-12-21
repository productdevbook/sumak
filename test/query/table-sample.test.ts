import { describe, expect, expectTypeOf, it } from "vitest"

import { InvalidArgumentError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import type { Sumak } from "../../src/index.ts"
import { mariadb, mssql, mysql, pg, sqlite } from "./from-fixture.ts"
import type { Row, schema } from "./from-fixture.ts"

describe("tableSample()", () => {
  it("prints BERNOULLI and SYSTEM on PostgreSQL", () => {
    const query = pg
      .tableSample("orders", { method: "bernoulli", percent: 1, seed: 42 })
      .select("total")
    expectTypeOf<Row<typeof query>>().toEqualTypeOf<{ total: number }>()
    expect(query.toSQL()).toEqual({
      sql: 'SELECT "total" FROM "orders" TABLESAMPLE BERNOULLI (1) REPEATABLE (42)',
      params: [],
    })
    expect(
      pg
        .tableSample("orders", { method: "system", percent: 0.5 }, "o")
        .select("id")
        .where(({ o }) => o.total.gt(1))
        .toSQL().sql,
    ).toBe('SELECT "id" FROM "orders" AS "o" TABLESAMPLE SYSTEM (0.5) WHERE ("total" > $1)')
  })

  it("prints a page sample on SQL Server, and refuses bernoulli", () => {
    expect(
      mssql.tableSample("orders", { method: "system", percent: 1, seed: 42 }).select("id").toSQL()
        .sql,
    ).toBe("SELECT [id] FROM [orders] TABLESAMPLE (1 PERCENT) REPEATABLE (42)")
    expect(() =>
      // @ts-expect-error SQL Server samples pages only
      mssql.tableSample("orders", { method: "bernoulli", percent: 1 }).select("id").toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
    expect(() =>
      mssql.tableSample("orders", { method: "system", percent: 1, seed: 0 }).select("id").toSQL(),
    ).toThrow("1 or more on SQL Server")
  })

  it("leaves a dialect's query root assignable to the root of any dialect", () => {
    expectTypeOf(sqlite).toExtend<Sumak<typeof schema>>()
    expectTypeOf(mssql).toExtend<Sumak<typeof schema>>()
  })

  it("is refused on MySQL, MariaDB and SQLite", () => {
    const sample = { method: "system", percent: 1 } as const
    // @ts-expect-error TABLESAMPLE is not available on mysql
    expect(() => mysql.tableSample("orders", sample).select("id").toSQL()).toThrow(
      "TABLESAMPLE is not supported in mysql",
    )
    // @ts-expect-error TABLESAMPLE is not available on mariadb
    expect(() => mariadb.tableSample("orders", sample).select("id").toSQL()).toThrow(
      "TABLESAMPLE is not supported in mariadb",
    )
    // @ts-expect-error TABLESAMPLE is not available on sqlite
    expect(() => sqlite.tableSample("orders", sample).select("id").toSQL()).toThrow(
      "TABLESAMPLE is not supported in sqlite",
    )
  })

  it("refuses a percent, a seed or a method that is not one", () => {
    const sample = (given: unknown) => () => pg.tableSample("orders", given as never)
    expect(sample({ method: "system", percent: 101 })).toThrow(InvalidArgumentError)
    expect(sample({ method: "system", percent: -1 })).toThrow("from 0 to 100")
    expect(sample({ method: "system", percent: "1) --" })).toThrow("from 0 to 100")
    expect(sample({ method: "system", percent: 1, seed: 1.5 })).toThrow("seed is a whole number")
    expect(sample({ method: "SYSTEM", percent: 1 })).toThrow("it takes one of: bernoulli, system")
  })
})
