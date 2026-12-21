import { describe, expect, expectTypeOf, it } from "vitest"

import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidArgumentError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { placeholder, sumak } from "../../src/index.ts"
import { pgDialect, vector } from "../../src/pg.ts"
import type { Expression } from "../../src/query/expression.ts"
import { column } from "../../src/query/expression.ts"
import * as f from "../../src/query/functions.ts"
import { integer, jsonb, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { expectSql, makeRoot, roots } from "./functions-fixture.ts"

const s = column<string>("s")
const sn = column<string | null>("s")
const embedding = column<number[] | null>("embedding")
const doc = column<{ a: number }>("doc")
const untyped = f as unknown as Record<string, (...args: unknown[]) => unknown>

describe("lengths, counts and digits", () => {
  it.each([
    ["left", () => f.left(s, -1)],
    ["right", () => f.right(s, 1.5)],
    ["repeat", () => f.repeat(s, Number.NaN)],
    ["lpad", () => f.lpad(s, 2 ** 53, "x")],
    ["rpad", () => f.rpad(s, "3; DROP TABLE x" as never, "x")],
    ["trunc", () => f.trunc(1.5, -1)],
    ["highlight", () => f.highlight(f.textSearch([s], "x"), { column: -1, start: "", stop: "" })],
  ])("%s takes a non-negative integer", (_name, build) => {
    expect(build).toThrow(InvalidArgumentError)
  })

  it("lpad and rpad refuse an empty fill", () => {
    expect(() => f.lpad(s, 3, "")).toThrow(/at least one character/)
    expect(() => f.rpad(s, 3, "")).toThrow(/at least one character/)
  })

  it("concatWs refuses fewer than two values", () => {
    expect(() => untyped.concatWs!("-", "a")).toThrow(InvalidArgumentError)
  })

  it("dateDiff refuses a unit it does not count", () => {
    for (const unit of ["hour", "constructor", "day); DROP TABLE x"]) {
      expect(() => untyped.dateDiff!(unit, "2024-01-01", "2024-01-02")).toThrow(
        InvalidArgumentError,
      )
    }
  })

  it("trunc with digits throws on SQLite", () => {
    expect(() =>
      makeRoot(sqliteDialect())
        .selectFrom("events")
        .select(({ events: e }) => ({ x: f.trunc(e.points, 1) }))
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})

describe("a call by name prints as it was written", () => {
  it("sqlFn is not rewritten", () => {
    expectSql(
      (q) => q.selectFrom("events").select({ x: f.sqlFn("trunc", 1), y: f.sqlFn("random") }),
      {
        pg: ['SELECT trunc($1) AS "x", random() AS "y" FROM "events"', [1]],
        sqlite: ['SELECT trunc(?) AS "x", random() AS "y" FROM "events"', [1]],
      },
    )
  })
})

describe("jsonb functions", () => {
  it("bind null as the JSON null, and strings and arrays as JSON", () => {
    expectSql(
      (q) =>
        q.selectFrom("events").select(({ events: e }) => ({
          a: f.jsonSet(e.doc, ["k", 0], null),
          b: f.jsonContains(e.doc, "x"),
          c: f.jsonConcat(e.doc, [1, "2"]),
        })),
      {
        pg: [
          'SELECT jsonb_set("doc", $1::text[], $2::jsonb, true) AS "a", ("doc" @> $3::jsonb) AS "b", ("doc" || $4::jsonb) AS "c" FROM "events"',
          [["k", "0"], "null", '"x"', '[1,"2"]'],
        ],
      },
    )
  })

  it("parenthesise a path operand", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("events")
          .select("id")
          .where(({ events: e }) => f.jsonContains(e.doc.at("a"), e.doc.at("b"))),
      { pg: [`SELECT "id" FROM "events" WHERE (("doc"->'a') @> ("doc"->'b'))`] },
    )
  })

  it("refuse a value JSON cannot hold and an empty path", () => {
    expect(() =>
      roots.pg
        .selectFrom("events")
        .select({ x: f.jsonContains(doc, new Map()) })
        .toSQL(),
    ).toThrow(/JSON can hold/)
    expect(() => f.jsonSet(doc, [], 1)).toThrow(InvalidArgumentError)
    expect(() => f.jsonDeletePath(doc, [])).toThrow(InvalidArgumentError)
  })

  it("take a placeholder and encode its value when it is filled", () => {
    const q = roots.pg
      .selectFrom("events")
      .select("id")
      .where(({ events: e }) => f.jsonContains(e.doc, placeholder("d")))
      .toCompiled<{ d: unknown }>()
    expect(q({ d: { a: [1] } })).toEqual({
      sql: 'SELECT "id" FROM "events" WHERE ("doc" @> $1::jsonb)',
      params: ['{"a":[1]}'],
    })
  })

  it("keep the type of the value they change", () => {
    expectTypeOf(f.jsonConcat(doc, { a: 1 })).toEqualTypeOf<Expression<{ a: number }>>()
    expectTypeOf(f.jsonSet(doc, ["a"], 1)).toEqualTypeOf<Expression<{ a: number }>>()
    expectTypeOf(f.jsonContains(doc, {})).toEqualTypeOf<Expression<boolean>>()
  })
})

describe("pgvector distances", () => {
  it.each([
    ["l2Distance", "<->"],
    ["cosineDistance", "<=>"],
    ["negativeInnerProduct", "<#>"],
    ["l1Distance", "<+>"],
  ] as const)("%s prints %s", (name, op) => {
    expectSql(
      (q) =>
        q
          .selectFrom("events")
          .select({ x: f[name](embedding, [1, 2.5]), y: f[name](embedding, embedding) }),
      {
        pg: [
          `SELECT ("embedding" ${op} $1::vector) AS "x", ("embedding" ${op} "embedding") AS "y" FROM "events"`,
          ["[1,2.5]"],
        ],
        mysql: { throws: "pgvector distance operators is not supported" },
        sqlite: { throws: "pgvector distance operators is not supported" },
        mssql: { throws: "pgvector distance operators is not supported" },
      },
    )
  })

  it("refuses a value that is not a list of finite numbers", () => {
    for (const value of [[], [1, Number.NaN], ["1"], "[1]"]) {
      expect(() =>
        roots.pg
          .selectFrom("events")
          .select({ x: f.l2Distance(embedding, value as never) })
          .toSQL(),
      ).toThrow(/array of finite numbers/)
    }
  })

  it("orders by a schema column, and fills a placeholder", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        casing: "snake_case",
        tables: { items: { id: integer().primaryKey(), bodyVector: vector(3), meta: jsonb() } },
      }),
    })
    const q = db
      .selectFrom("items")
      .select("id")
      .orderBy(({ items }) => f.l2Distance(items.bodyVector, placeholder("v")))
      .limit(5)
      .toCompiled<{ v: number[] }>()
    expect(q({ v: [1, 2, 3] })).toEqual({
      sql: 'SELECT "id" FROM "items" ORDER BY ("body_vector" <-> $1::vector) ASC LIMIT $2',
      params: ["[1,2,3]", 5],
    })
  })
})

describe("full-text helpers", () => {
  const markers = { start: "<b>", stop: "</b>" }

  it('mode "web" is websearch_to_tsquery on PostgreSQL and an error elsewhere', () => {
    expectSql(
      (q) =>
        q
          .selectFrom("events")
          .select("id")
          .where(({ events: e }) =>
            f.textSearch([e.name], "a -b", { mode: "web", language: "english" }),
          ),
      {
        pg: [
          `SELECT "id" FROM "events" WHERE (to_tsvector('english', "name") @@ websearch_to_tsquery('english', $1))`,
          ["a -b"],
        ],
        mysql: { throws: "websearch_to_tsquery is not supported" },
        sqlite: { throws: "websearch_to_tsquery is not supported" },
        mssql: { throws: "websearch_to_tsquery is not supported" },
      },
    )
  })

  it("textRank", () => {
    expectSql(
      (q) =>
        q.selectFrom("events").select(({ events: e }) => ({
          r: f.textRank(f.textSearch([e.name], "a", { language: "simple" })),
        })),
      {
        pg: [
          `SELECT ts_rank(to_tsvector('simple', "name"), to_tsquery('simple', $1)) AS "r" FROM "events"`,
          ["a"],
        ],
        mysql: { throws: "textRank() is not supported" },
        sqlite: ['SELECT -bm25("events") AS "r" FROM "events"'],
        mssql: { throws: "textRank() is not supported" },
      },
    )
  })

  it("highlight in the PostgreSQL form", () => {
    expectSql(
      (q) =>
        q.selectFrom("events").select(({ events: e }) => ({
          h: f.highlight(e.name, f.textSearch([e.name], "a", { language: "simple" }), markers),
        })),
      {
        pg: [
          `SELECT ts_headline('simple', "name", to_tsquery('simple', $1), $2) AS "h" FROM "events"`,
          ["a", 'StartSel="<b>", StopSel="</b>"'],
        ],
        mysql: { throws: "highlight() is not supported" },
        sqlite: { throws: "is the PostgreSQL form" },
        mssql: { throws: "highlight() is not supported" },
      },
    )
  })

  it("highlight in the SQLite form", () => {
    expectSql(
      (q) =>
        q.selectFrom("events").select(({ events: e }) => ({
          h: f.highlight(f.textSearch([e.name], "a"), { column: 1, ...markers }),
        })),
      {
        pg: { throws: "is the SQLite form" },
        mysql: { throws: "highlight() is not supported" },
        sqlite: ['SELECT highlight("events", 1, ?, ?) AS "h" FROM "events"', ["<b>", "</b>"]],
        mssql: { throws: "highlight() is not supported" },
      },
    )
  })

  it("the marker may not end the option it is written in", () => {
    for (const start of ["a,b", 'a"', "a'", "a\\"]) {
      expect(() => f.highlight(s, f.textSearch([s], "a"), { start, stop: "" })).toThrow(
        InvalidArgumentError,
      )
    }
  })

  it("SQLite needs the table without an alias, also inside a join", () => {
    const db = sumak({
      dialect: sqliteDialect(),
      schema: defineSchema({
        tables: { docs: { id: integer(), body: text() }, notes: { id: integer(), body: text() } },
      }),
    })
    const joined = db
      .selectFrom("notes")
      .innerJoin("docs", ({ notes, docs }) => docs.id.eq(notes.id))
      .select(({ docs }) => ({ r: f.textRank(f.textSearch([docs.body], "a")) }))
      .toSQL().sql
    expect(joined).toContain('SELECT -bm25("docs") AS "r"')
    const aliased = db
      .selectFrom("docs", "d")
      .select(({ d }) => ({ r: f.textRank(f.textSearch([d.body], "a")) }))
    expect(() => aliased.toSQL()).toThrow(/without an alias/)
  })

  it("take the result of textSearch() only", () => {
    expect(() => f.textRank(s.eq("a"))).toThrow(InvalidArgumentError)
    expect(() => f.highlight(s, s.eq("a"), markers)).toThrow(InvalidArgumentError)
  })
})

describe("result types", () => {
  it("are null when an argument can be", () => {
    expectTypeOf(f.left(s, 1)).toEqualTypeOf<Expression<string>>()
    expectTypeOf(f.right(sn, 1)).toEqualTypeOf<Expression<string | null>>()
    expectTypeOf(f.lpad(sn, 1, "x")).toEqualTypeOf<Expression<string | null>>()
    expectTypeOf(f.concatWs("-", sn, "x")).toEqualTypeOf<Expression<string>>()
    expectTypeOf(f.random()).toEqualTypeOf<Expression<number>>()
    expectTypeOf(f.atan2(1, column<number | null>("x"))).toEqualTypeOf<Expression<number | null>>()
    expectTypeOf(f.dateDiff("day", new Date(), new Date())).toEqualTypeOf<Expression<number>>()
    expectTypeOf(f.l2Distance(embedding, [1])).toEqualTypeOf<Expression<number | null>>()
    expectTypeOf(f.highlight(s, f.textSearch([s], "a"), { start: "", stop: "" })).toEqualTypeOf<
      Expression<string>
    >()
  })
})
