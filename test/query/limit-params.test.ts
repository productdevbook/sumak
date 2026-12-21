import { describe, expect, expectTypeOf, it } from "vitest"

import { placeholder } from "../../src/builder/compiled.ts"
import { compileDDL, ddl } from "../../src/ddl.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidArgumentError, ParameterLimitError } from "../../src/errors.ts"
import { queryLimit } from "../../src/index.ts"
import { boolean, integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      age: integer().notNull(),
      active: boolean().notNull(),
    },
  },
})

const dbs = {
  pg: sumak({ dialect: pgDialect(), schema }),
  mysql: sumak({ dialect: mysqlDialect(), schema }),
  sqlite: sumak({ dialect: sqliteDialect(), schema }),
  mssql: sumak({ dialect: mssqlDialect(), schema }),
}

const each = Object.entries(dbs) as unknown as [string, typeof dbs.pg][]

describe.each(each)("a page is one statement text on %s", (dialect, db) => {
  it("limit(10) and limit(20) differ in the parameters only", () => {
    const page = (n: number) => db.selectFrom("users").select("id").limit(n).toSQL()
    expect(page(20).sql).toBe(page(10).sql)
    expect([page(10).params, page(20).params]).toEqual([[10], [20]])
  })

  it("the first page and the third share the text", () => {
    const page = (offset: number) =>
      db.selectFrom("users").select("id").orderBy("id").limit(10).offset(offset).toSQL()
    expect(page(20).sql).toBe(page(0).sql)
    expect(page(20).params).toEqual(dialect === "mssql" ? [20, 10] : [10, 20])
  })

  it("the limit of queryLimit is a parameter", () => {
    const capped = db.use(queryLimit({ maxRows: 7 }))
    expect(capped.selectFrom("users").select("id").toSQL().params).toEqual([7])
  })
})

describe("SQL Server forms", () => {
  const users = () => dbs.mssql.selectFrom("users").select("id")

  it("a limit alone is TOP, before the parameters of the select list and WHERE", () => {
    expect(
      dbs.mssql
        .selectFrom("users")
        .select(({ users: u }) => ({ next: u.age.add(1) }))
        .where(({ users: u }) => u.age.gt(18))
        .limit(5)
        .toSQL(),
    ).toEqual({
      sql: "SELECT TOP (@p0) ([age] + @p1) AS [next] FROM [users] WHERE ([age] > @p2)",
      params: [5, 1, 18],
    })
  })

  it("a limit with an offset is FETCH NEXT, also on a set operation", () => {
    expect(users().orderBy("id").limit(10).offset(20).toSQL()).toEqual({
      sql: "SELECT [id] FROM [users] ORDER BY [id] ASC OFFSET @p0 ROWS FETCH NEXT @p1 ROWS ONLY",
      params: [20, 10],
    })
    expect(users().unionAll(users()).orderBy("id").limit(10).toSQL()).toEqual({
      sql: "SELECT [id] FROM [users] UNION ALL SELECT [id] FROM [users] ORDER BY [id] ASC OFFSET 0 ROWS FETCH NEXT @p0 ROWS ONLY",
      params: [10],
    })
  })
})

describe("limit(placeholder()) and offset(placeholder())", () => {
  it.each(each)("fill in at the call on %s", (dialect, db) => {
    const page = db
      .selectFrom("users")
      .select("id")
      .orderBy("id")
      .limit(placeholder("pageSize"))
      .offset(placeholder("from"))
      .toCompiled<{ pageSize: number; from: number }>()
    expect(page({ pageSize: 10, from: 30 }).params).toEqual(
      dialect === "mssql" ? [30, 10] : [10, 30],
    )
    expect(page.sql).toBe(page({ pageSize: 11, from: 0 }).sql)
    expectTypeOf(page).parameter(0).toEqualTypeOf<{ pageSize: number; from: number }>()
  })

  const compiled = dbs.pg
    .selectFrom("users")
    .select("id")
    .limit(placeholder("n"))
    .toCompiled<{ n: number }>()

  it.each([
    [null, "null"],
    [undefined, "undefined"],
    [-1, "-1"],
    [2.5, "2.5"],
    ["5", '"5"'],
    [Number.NaN, "NaN"],
  ])("refuses %s before the driver sees it", (value, shown) => {
    const run = () => compiled({ n: value as never })
    expect(run).toThrow(InvalidArgumentError)
    expect(run).toThrow(`.limit() needs a non-negative integer, got ${shown}`)
  })

  it("names offset() in the message, with other slots around it", () => {
    const page = dbs.pg
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.age.gt(placeholder("age")))
      .limit(5)
      .offset(placeholder("from"))
      .toCompiled<{ age: number; from: number }>()
    expect(page({ age: 18, from: 10 }).params).toEqual([18, 5, 10])
    expect(() => page({ age: 18, from: -1 })).toThrow(
      ".offset() needs a non-negative integer, got -1",
    )
  })

  it("0 passes for TOP and is refused for FETCH NEXT on SQL Server", () => {
    const users = dbs.mssql.selectFrom("users").select("id").orderBy("id")
    const top = users.limit(placeholder("n")).toCompiled<{ n: number }>()
    expect(top({ n: 0 }).params).toEqual([0])
    const fetch = users.limit(placeholder("n")).offset(5).toCompiled<{ n: number }>()
    expect(fetch({ n: 1 }).params).toEqual([5, 1])
    expect(() => fetch({ n: 0 })).toThrow(
      ".limit() needs a positive integer in FETCH NEXT on SQL Server, got 0",
    )
  })

  it("works on UPDATE and DELETE", () => {
    const update = dbs.mysql
      .update("users")
      .set({ active: false })
      .allRows()
      .limit(placeholder("n"))
      .toCompiled<{ n: number }>()
    expect(update({ n: 3 })).toEqual({
      sql: "UPDATE `users` SET `active` = ? LIMIT ?",
      params: [false, 3],
    })
    expect(() => update({ n: -3 })).toThrow(".limit() needs a non-negative integer, got -3")
    const remove = dbs.mysql.deleteFrom("users").allRows().limit(placeholder("n")).toCompiled()
    expect(remove({ n: 3 }).params).toEqual([3])
  })
})

describe("where a parameter cannot go or counts", () => {
  it("a view keeps the number in the text", () => {
    const top = dbs.pg.selectFrom("users").select("id").orderBy("id").limit(5).offset(2).build()
    const view = compileDDL(dbs.pg, ddl(dbs.pg).createView("top_users").asSelect(top).build())
    expect(view.sql).toBe(
      'CREATE VIEW "top_users" AS SELECT "id" FROM "users" ORDER BY "id" ASC LIMIT 5 OFFSET 2',
    )
    expect(view.params).toEqual([])
    const mssqlTop = dbs.mssql.selectFrom("users").select("id").limit(5).build()
    const mssqlView = ddl(dbs.mssql).createView("top_users").asSelect(mssqlTop).build()
    expect(compileDDL(dbs.mssql, mssqlView).sql).toBe(
      "CREATE VIEW [top_users] AS SELECT TOP (5) [id] FROM [users]",
    )
  })

  it("the limit counts toward maxParameters", () => {
    const db = sumak({ dialect: pgDialect(), schema, maxParameters: 2 } as never) as typeof dbs.pg
    const two = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.id.in([1, 2]))
    expect(two.toSQL().params).toEqual([1, 2])
    expect(() => two.limit(1).toSQL()).toThrow(ParameterLimitError)
  })
})
