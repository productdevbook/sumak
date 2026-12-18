import { describe, expect, expectTypeOf, it } from "vitest"

import type { Expression } from "../../src/query/expression.ts"
import * as f from "../../src/query/functions.ts"
import type { RowOf } from "../../src/query/select.ts"
import { sql } from "../../src/query/sql.ts"
import { expectSql, roots } from "./functions-fixture.ts"

describe("sql template", () => {
  it("binds values and embeds expressions", () => {
    expectSql(
      (q) =>
        q.selectFrom("events").select(({ events: e }) => ({
          x: sql<string>`lower(${e.name}) || ${"z"}`,
        })),
      {
        pg: ['SELECT lower("events"."name") || $1 AS "x" FROM "events"', ["z"]],
        sqlite: ['SELECT lower("events"."name") || ? AS "x" FROM "events"', ["z"]],
      },
    )
  })

  it("is an Expression of the new type: methods and functions apply without expr()", () => {
    const expression = sql<number>`1 + ${2}`
    expectTypeOf(expression).toEqualTypeOf<Expression<number>>()
    expect(expression.gt(0).node.type).toBe("binary_op")
    expectTypeOf(f.abs(expression)).toEqualTypeOf<Expression<number>>()
    expectSql(
      (q) =>
        q
          .selectFrom("events")
          .select("id")
          .where(() => sql<number>`strlen(${"abc"})`.gt(2)),
      {
        pg: ['SELECT "id" FROM "events" WHERE (strlen($1) > $2)', ["abc", 2]],
        mysql: ["SELECT `id` FROM `events` WHERE (strlen(?) > ?)", ["abc", 2]],
      },
    )
  })

  it("types a select row by its type argument", () => {
    const query = roots.pg.selectFrom("events").select(() => ({ x: sql<Date>`now()` }))
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{ x: Date }>()
  })

  it("nests", () => {
    const inner = sql`${"a"}`
    const outer = sql`concat(${inner}, ${"b"})`
    expect(outer.node).toMatchObject({ type: "raw", params: ["a", "b"] })
  })

  it("has the identifier and literal helpers", () => {
    expect(sql.ref("name", "events").node).toEqual({
      type: "column_ref",
      column: "name",
      table: "events",
    })
    expect(sql.table("events", "public").node).toMatchObject({ type: "raw", params: [] })
    expect(sql.unsafe("now()").node).toMatchObject({ type: "raw", sql: "now()" })
    expect(sql.lit(1).node).toEqual({ type: "literal", value: 1 })
  })

  it("types a literal as its own value, so it fits a typed operand", () => {
    const one = sql.lit(1)
    expectTypeOf(one).toEqualTypeOf<Expression<1>>()
    expectTypeOf(f.abs(one)).toEqualTypeOf<Expression<number>>()
    expect(f.abs(one).node).toMatchObject({ args: [{ type: "literal", value: 1 }] })
  })

  it("quotes identifiers and literals the way each dialect does", () => {
    expectSql(
      (q) =>
        q.selectFrom("events").select(({ events: e }) => ({
          x: sql<string>`${sql.ref("name", "events")} || ${sql.lit("abc")} || ${e.label} || ${"p"}`,
          y: sql<number>`(select count(*) from ${sql.table("items", "public")})`,
        })),
      {
        pg: [
          'SELECT "events"."name" || \'abc\' || "events"."label" || $1 AS "x", (select count(*) from "public"."items") AS "y" FROM "events"',
          ["p"],
        ],
        mysql: [
          "SELECT `events`.`name` || 'abc' || `events`.`label` || ? AS `x`, (select count(*) from `public`.`items`) AS `y` FROM `events`",
          ["p"],
        ],
        sqlite: [
          'SELECT "events"."name" || \'abc\' || "events"."label" || ? AS "x", (select count(*) from "public"."items") AS "y" FROM "events"',
          ["p"],
        ],
        mssql: [
          "SELECT [events].[name] || N'abc' || [events].[label] || @p0 AS [x], (select count(*) from [public].[items]) AS [y] FROM [events]",
          ["p"],
        ],
      },
    )
  })
})
