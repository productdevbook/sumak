import { describe, expect, expectTypeOf, it } from "vitest"

import { InvalidArgumentError, InvalidQueryError } from "../../src/errors.ts"
import { now as mssqlNow } from "../../src/mssql.ts"
import { now as mysqlNow } from "../../src/mysql.ts"
import { now } from "../../src/pg.ts"
import { val } from "../../src/query/expression.ts"
import { case_ } from "../../src/query/functions.ts"
import type { RowOf } from "../../src/query/select.ts"
import { sql } from "../../src/query/sql.ts"
import { now as sqliteNow } from "../../src/sqlite.ts"
import { mssql, mysql, pg, sqlite } from "./template-fixture.ts"

describe("db.select", () => {
  it("prints a SELECT with no FROM on every dialect", () => {
    expect(pg.select(() => ({ now: now(), one: val(1) })).toSQL()).toMatchObject({
      sql: 'SELECT NOW() AS "now", $1::int4 AS "one"',
      params: [1],
    })
    expect(mysql.select(() => ({ now: mysqlNow(), one: val(1) })).toSQL()).toMatchObject({
      sql: "SELECT NOW() AS `now`, ? AS `one`",
      params: [1],
    })
    expect(sqlite.select(() => ({ now: sqliteNow(), one: val(1) })).toSQL()).toMatchObject({
      sql: 'SELECT CURRENT_TIMESTAMP AS "now", ? AS "one"',
      params: [1],
    })
    expect(mssql.select(() => ({ now: mssqlNow(), one: val(1) })).toSQL()).toMatchObject({
      sql: "SELECT CURRENT_TIMESTAMP AS [now], @p0 AS [one]",
      params: [1],
    })
  })

  it("types the row", () => {
    const q = pg.select(() => ({
      now: now(),
      one: val(1),
      s: val("x"),
      b: val(true),
      n: val(null),
      kind: sql<"a" | "b">`'a'`,
    }))
    expectTypeOf<RowOf<typeof q>>().toEqualTypeOf<{
      now: Date
      one: number
      s: string
      b: boolean
      n: null
      kind: "a" | "b"
    }>()
  })

  it("keeps from absent in the node and takes where", () => {
    const q = pg.select(() => ({ one: val(1) })).where(() => val<number>(2).gt(1))
    expect("from" in q.build() && q.build().from !== undefined).toBe(false)
    expect(q.toSQL().sql).toBe('SELECT $1::int4 AS "one" WHERE ($2 > $3)')
  })

  it("gives the callback no tables", () => {
    expectTypeOf<Parameters<Parameters<typeof pg.select>[0]>>().toEqualTypeOf<[]>()
    // @ts-expect-error there is no scope to destructure
    expect(() => pg.select(({ users }) => ({ id: users.id }))).toThrow()
  })

  it("refuses what needs a table", () => {
    const q = pg.select(() => ({ one: val(1) }))
    // @ts-expect-error nothing to select all of
    expect(() => q.selectAll()).toThrow(InvalidQueryError)
    expect(() => q.innerJoin("users", () => val<number>(1).eq(1))).toThrow(InvalidQueryError)
    expect(() => pg.select("id" as never)).toThrow(InvalidArgumentError)
  })

  it("is a query: a CTE, a set operation and a subquery take it", () => {
    const one = pg.select(() => ({ n: val(1) }))
    expect(one.unionAll(pg.select(() => ({ n: val(2) }))).toSQL().sql).toBe(
      'SELECT $1::int4 AS "n" UNION ALL SELECT $2::int4 AS "n"',
    )
    expect(pg.with("a", one).selectFrom("a").select("n").toSQL().sql).toBe(
      'WITH "a" AS (SELECT $1::int4 AS "n") SELECT "n" FROM "a"',
    )
  })
})

describe("the type of a bound output on PostgreSQL", () => {
  it("casts numbers, booleans and dates, and nothing else", () => {
    const q = pg
      .select(() => ({
        i: val(-5),
        f: val(1.5),
        big: val(3_000_000_000),
        b: val(true),
        d: val(new Date(0)),
        s: val("x"),
        n: val(null),
      }))
      .toSQL()
    expect(q.sql).toBe(
      'SELECT $1::int4 AS "i", $2::float8 AS "f", $3::float8 AS "big", $4::boolean AS "b", $5::timestamptz AS "d", $6 AS "s", $7 AS "n"',
    )
  })

  it("casts in RETURNING", () => {
    const q = pg
      .insertInto("posts")
      .values({ userId: 1, title: "t" })
      .returning(() => ({ one: val(1) }))
      .toSQL()
    expect(q.sql).toBe(
      'INSERT INTO "posts" ("userId", "title") VALUES ($1, $2) RETURNING $3::int4 AS "one"',
    )
  })

  it("casts CASE results, except beside a string", () => {
    const of = (a: unknown, b: unknown) =>
      pg
        .selectFrom("users")
        .select(({ users: u }) => ({
          x: case_()
            .when(u.active.eq(true), a as never)
            .else_(b as never)
            .end(),
        }))
        .toSQL().sql
    expect(of(1, 2)).toContain("THEN $2::int4 ELSE $3::int4 END")
    expect(of(1, "a")).toContain("THEN $2 ELSE $3 END")
    expect(of(1.5, 2)).toContain("THEN $2::float8 ELSE $3::int4 END")
  })

  it("leaves a CASE value untyped beside a column, a string or a mix of kinds", () => {
    const of = (a: unknown, b: unknown) =>
      pg
        .selectFrom("users")
        .select(({ users: u }) => ({
          x: case_()
            .when(u.active.eq(true), a as never)
            .else_(b as never)
            .end(),
        }))
        .toSQL().sql
    const on = sql.ref("active")
    const inner = case_()
      .when(on as never, 1)
      .else_(2)
      .end()
    expect(of(1, sql.ref("name"))).toContain('THEN $2 ELSE "name" END')
    expect(of(1, true)).toContain("THEN $2 ELSE $3 END")
    expect(of(1, 10n)).toContain("THEN $2 ELSE $3 END")
    expect(of("a", inner)).toContain('THEN $2 ELSE CASE WHEN "active" THEN $3 ELSE $4 END END')
    expect(of(1.5, inner)).toContain(
      'THEN $2::float8 ELSE CASE WHEN "active" THEN $3::int4 ELSE $4::int4 END END',
    )
  })

  it("casts the dates of a CASE in an output, not in a write", () => {
    const at = case_()
      .when(sql<boolean>`true`, new Date(0))
      .else_(new Date(1))
      .end()
    expect(pg.select(() => ({ at })).toSQL().sql).toBe(
      'SELECT CASE WHEN true THEN $1::timestamptz ELSE $2::timestamptz END AS "at"',
    )
    expect(pg.update("users").set({ at }).allRows().toSQL().sql).toBe(
      'UPDATE "users" SET "at" = CASE WHEN true THEN $1 ELSE $2 END',
    )
  })

  it("lets a column decide the type of a set operation's output", () => {
    const column = (name: "age" | "price" | "at") =>
      pg.selectFrom("users").select(({ users: u }) => ({ x: u[name] })) as any
    const value = (x: unknown) => pg.select(() => ({ x: val(x as never) })) as any
    const last = (q: any): string => q.toSQL().sql.split("UNION ALL ").at(-1)
    expect(last(column("price").unionAll(value(0.1)))).toBe('SELECT $1 AS "x"')
    expect(last(column("at").unionAll(value(new Date(0))))).toBe('SELECT $1 AS "x"')
    expect(last(column("age").unionAll(value(1)))).toBe('SELECT $1::int4 AS "x"')
    expect(value(new Date(0)).unionAll(column("at")).toSQL().sql).toMatch(/^SELECT \$1 AS/)
    expect(last(value(0.1).unionAll(value(0.2)))).toBe('SELECT $2::float8 AS "x"')
  })

  it("does not cast the dates a set operation inserts", () => {
    const row = (at: Date) => pg.select(() => ({ name: val("a"), at: val(at), age: val(1) }))
    const rows = row(new Date(0)).unionAll(row(new Date(1)))
    expect(pg.insertInto("users").fromSelect(["name", "at", "age"], rows).toSQL().sql).toBe(
      'INSERT INTO "users" ("name", "at", "age") SELECT $1 AS "name", $2 AS "at", $3::int4 AS "age" UNION ALL SELECT $4 AS "name", $5 AS "at", $6::int4 AS "age"',
    )
  })

  it("keeps the cast of the first operand of a recursive query", () => {
    const n = sql<number>`n + 0.5`
    const steps = pg.select(() => ({ n: val<number>(0.5) })).unionAll(pg.select(() => ({ n })))
    expect(pg.with("t", steps, { recursive: true }).selectFrom("t").select("n").toSQL().sql).toBe(
      'WITH RECURSIVE "t" AS (SELECT $1::float8 AS "n" UNION ALL SELECT n + 0.5 AS "n") SELECT "n" FROM "t"',
    )
  })

  it("leaves the select list of INSERT ... SELECT to the target columns", () => {
    const q = pg
      .insertInto("posts")
      .fromSelect(
        ["userId", "title"],
        pg.selectFrom("users").select(({ users: u }) => ({ userId: val(1), title: u.name })),
      )
      .toSQL()
    expect(q.sql).toBe(
      'INSERT INTO "posts" ("userId", "title") SELECT $1 AS "userId", "name" AS "title" FROM "users"',
    )
  })
})
