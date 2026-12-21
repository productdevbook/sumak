import { describe, expect, it } from "vitest"

import { placeholder } from "../../src/index.ts"
import { Expression, val } from "../../src/query/expression.ts"
import { case_, coalesce, jsonContains, round, sum } from "../../src/query/functions.ts"
import { dialects, expectSql, makeDb } from "./functions-fixture.ts"

const at = new Date("2026-02-03T04:05:06.000Z")

describe("a value as an output", () => {
  it("a select list names the type on PostgreSQL only", () => {
    expectSql(
      (q) =>
        q.selectFrom("events").select({
          i: val(1),
          min: val(-2147483648),
          big: val(2147483648),
          f: val(1.5),
          b: val(true),
        }),
      {
        pg: [
          'SELECT $1::int4 AS "i", $2::int4 AS "min", $3::float8 AS "big", $4::float8 AS "f", $5::boolean AS "b" FROM "events"',
          [1, -2147483648, 2147483648, 1.5, true],
        ],
        mysql: [
          "SELECT ? AS `i`, ? AS `min`, ? AS `big`, ? AS `f`, ? AS `b` FROM `events`",
          [1, -2147483648, 2147483648, 1.5, true],
        ],
        sqlite: [
          'SELECT ? AS "i", ? AS "min", ? AS "big", ? AS "f", ? AS "b" FROM "events"',
          [1, -2147483648, 2147483648, 1.5, 1],
        ],
        mssql: [
          "SELECT @p0 AS [i], @p1 AS [min], @p2 AS [big], @p3 AS [f], @p4 AS [b] FROM [events]",
          [1, -2147483648, 2147483648, 1.5, true],
        ],
      },
    )
  })

  it("a Date is timestamptz; a string, null and a placeholder have no cast", () => {
    expectSql(
      (q) =>
        q.selectFrom("events").select({
          at: val(at),
          s: val("a"),
          n: val(null),
          p: val(placeholder("p") as never),
        }),
      {
        pg: [
          'SELECT $1::timestamptz AS "at", $2 AS "s", $3 AS "n", $4 AS "p" FROM "events"',
          [at.toISOString(), "a", null, expect.objectContaining({ name: "p" })],
        ],
      },
    )
  })

  it("a CASE branch has it, an argument and a condition do not", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("events")
          .select(({ events: e }) => ({
            x: case_().when(e.points.gt(10), 1).else_(0).end(),
            y: coalesce(e.points, 0),
          }))
          .where(({ events: e }) => e.points.eq(3)),
      {
        pg: [
          'SELECT CASE WHEN ("points" > $1) THEN $2::int4 ELSE $3::int4 END AS "x", COALESCE("points", $4) AS "y" FROM "events" WHERE ("points" = $5)',
          [10, 1, 0, 0, 3],
        ],
      },
    )
  })

  it("a set operation casts a value only where that keeps the type of the other operand", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("events")
          .select(({ events: e }) => ({ a: e.at, b: e.points, c: e.points, d: val(1.5 as number) }))
          .unionAll(
            q.selectFrom("items").select({
              a: val(at as Date | null),
              b: val(1 as number),
              c: val(1.5 as number),
              d: val(2 as number),
            }),
          ),
      {
        pg: [
          'SELECT "at" AS "a", "points" AS "b", "points" AS "c", $1::float8 AS "d" FROM "events" UNION ALL SELECT $2 AS "a", $3::int4 AS "b", $4 AS "c", $5::int4 AS "d" FROM "items"',
          [1.5, at.toISOString(), 1, 1.5, 2],
        ],
      },
    )
  })

  it("a CASE branch has no cast beside a column it could change or a string it could not read", () => {
    expectSql(
      (q) =>
        q.selectFrom("events").select(({ events: e }) => ({
          x: case_().when(e.active.eq(true), 1.5).else_(e.points).end(),
          y: case_().when(e.active.eq(true), 1).else_("none").end(),
        })),
      {
        pg: [
          'SELECT CASE WHEN ("active" = $1) THEN $2 ELSE "points" END AS "x", CASE WHEN ("active" = $3) THEN $4 ELSE $5 END AS "y" FROM "events"',
          [true, 1.5, true, 1, "none"],
        ],
      },
    )
  })

  it("INSERT ... SELECT DISTINCT casts its values, a plain one does not", () => {
    const db = makeDb(dialects.pg)
    const source = db
      .selectFrom("events")
      .select(({ events: e }) => ({ eventId: e.id, price: val(1 as number) }))
    const sql = (q: typeof source) =>
      db.insertInto("items").fromSelect(["eventId", "price"], q).toSQL().sql
    expect(sql(source)).toContain('$1 AS "price"')
    expect(sql(source.distinct())).toContain('$1::int4 AS "price"')
  })

  it("a query used in a UNION keeps its casts when it is used alone", () => {
    const db = makeDb(dialects.pg)
    const value = db.selectFrom("events").select({ x: val(1.5 as number) })
    const column = db.selectFrom("events").select(({ events: e }) => ({ x: e.points }))
    expect(value.unionAll(column).toSQL().sql).toContain('SELECT $1 AS "x"')
    expect(value.toSQL().sql).toContain('SELECT $1::float8 AS "x"')
  })

  it("a value that names its type is not cast again", () => {
    const typed = new Expression<unknown>({
      type: "param",
      index: 0,
      value: "{}",
      castType: "jsonb",
    })
    expectSql(
      (q) =>
        q
          .selectFrom("events")
          .select(({ events: e }) => ({ x: typed, y: jsonContains(e.doc, typed) })),
      {
        pg: ['SELECT $1::jsonb AS "x", ("doc" @> $2::jsonb) AS "y" FROM "events"', ["{}", "{}"]],
      },
    )
  })
})

describe("round() on PostgreSQL stays numeric where the result is stored or summed", () => {
  const db = makeDb(dialects.pg)

  it("in SET and SUM, and a number in an output", () => {
    expect(
      db
        .update("events")
        .set(({ events: e }) => ({ points: round(e.points, 2) }))
        .where(({ events: e }) => e.id.eq(1))
        .returning(({ events: e }) => ({ r: round(e.points, 2) }))
        .toSQL().sql,
    ).toBe(
      'UPDATE "events" SET "points" = ROUND("points"::numeric, 2) WHERE ("id" = $1) RETURNING ROUND("points"::numeric, 2)::float8 AS "r"',
    )
    expect(
      db
        .selectFrom("events")
        .select(({ events: e }) => {
          const r = round(e.points, 2)
          return { s: sum(r), r }
        })
        .toSQL().sql,
    ).toBe(
      'SELECT SUM(ROUND("points"::numeric, 2)) AS "s", ROUND("points"::numeric, 2)::float8 AS "r" FROM "events"',
    )
  })

  it("in INSERT ... SELECT, with the GROUP BY that repeats it", () => {
    expect(
      db
        .insertInto("items")
        .fromSelect(
          ["eventId", "price"],
          db
            .selectFrom("events")
            .select(({ events: e }) => ({ eventId: val(1 as number), price: round(e.points, 2) }))
            .groupBy(({ events: e }) => round(e.points, 2)),
        )
        .toSQL().sql,
    ).toBe(
      'INSERT INTO "items" ("eventId", "price") SELECT $1 AS "eventId", ROUND("points"::numeric, 2) AS "price" FROM "events" GROUP BY ROUND("points"::numeric, 2)',
    )
  })
})
