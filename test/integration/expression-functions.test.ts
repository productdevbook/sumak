import type { PGlite } from "@electric-sql/pglite"
import { beforeAll, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { val } from "../../src/query/expression.ts"
import type { Expression } from "../../src/query/expression.ts"
import {
  anyOf,
  array,
  arrayAgg,
  coalesce,
  concat,
  count,
  dateDiff,
  greatest,
  jsonAgg,
  jsonBuildObject,
  sqlFn,
  toJson,
  highlight,
  jsonConcat,
  jsonContainedBy,
  jsonContains,
  jsonDeletePath,
  jsonHasAllKeys,
  jsonHasAnyKey,
  jsonHasKey,
  jsonSet,
  random,
  textRank,
  textSearch,
  trunc,
} from "../../src/query/functions.ts"
import {
  doublePrecision,
  integer,
  jsonb,
  numeric,
  text,
  timestamp,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

const schema = defineSchema({
  tables: {
    docs: {
      id: integer().primaryKey(),
      body: text().notNull(),
      doc: jsonb<Record<string, unknown>>().notNull(),
      score: doublePrecision(),
      at: timestamp().notNull(),
    },
  },
})

let pg: PGlite
const connect = () => sumak({ dialect: pgDialect(), schema, driver: pgliteDriver(pg) })

beforeAll(async () => {
  pg = await sharedPglite()
  await pg.exec(`
    CREATE TABLE docs (id int PRIMARY KEY, body text NOT NULL, doc jsonb NOT NULL, score float8, at timestamp NOT NULL);
    INSERT INTO docs VALUES
      (1, 'the quick fox', '[[1,2]]', 1.29, '2024-12-31 23:59:59'),
      (2, 'a fox and a fox and a dog', '[{"a":1,"b":2}]', -1.29, '2024-02-29 00:00:00'),
      (3, 'a slow dog', '{"a":[1,2]}', NULL, '2025-01-01 00:00:00'),
      (4, 'no animal', '{"a":{"b":1,"c":2},"k":true}', 0, '2025-01-01 00:00:00');
    CREATE TABLE many_docs (id int PRIMARY KEY, doc jsonb NOT NULL);
    INSERT INTO many_docs SELECT i, jsonb_build_object('n', i, 'tag', 't' || i) FROM generate_series(1, 5000) i;
    CREATE INDEX many_docs_doc ON many_docs USING gin (doc);
    ANALYZE many_docs;
  `)
}, 60_000)

it("concat() takes plain values of any type", async () => {
  const rows = await connect()
    .selectFrom("docs")
    .select(({ docs }) => ({
      text: concat("#", docs.id as Expression<any>, " ", docs.body, val<any>(5)),
    }))
    .where(({ docs }) => docs.id.eq(4))
    .many()
  expect(rows).toEqual([{ text: "#4 no animal5" }])
})

it("functions of any type take plain values", async () => {
  const rows = await connect()
    .selectFrom("docs")
    .select({
      built: jsonBuildObject({ a: "a", b: 1, c: 1.5, d: true, e: null, g: [1, 2] }),
      json: toJson(1),
      made: sqlFn("jsonb_build_array", 1, "a"),
      top: greatest(9, 10),
      list: array([1, 2]),
    })
    .limit(1)
    .many()
  expect(rows).toEqual([
    {
      built: { a: "a", b: 1, c: 1.5, d: true, e: null, g: [1, 2] },
      json: 1,
      made: [1, "a"],
      top: 10,
      list: [1, 2],
    },
  ])
  const totals = await connect()
    .selectFrom("docs")
    .select({ n: count(1), all: jsonAgg(1), each: arrayAgg("x") })
    .many()
  expect(totals).toEqual([{ n: 4, all: [1, 1, 1, 1], each: ["x", "x", "x", "x"] }])
})

it("plain values beside a numeric column round nothing and leave its index usable", async () => {
  await pg.exec(`
    CREATE TABLE prices (id int PRIMARY KEY, price numeric(30, 20) NOT NULL);
    INSERT INTO prices VALUES (1, 1.5), (2, 1.50000000000000000001);
    CREATE INDEX prices_price ON prices (price);
    SET enable_seqscan = off;
  `)
  try {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: { prices: { id: integer().primaryKey(), price: numeric(30, 20).notNull() } },
      }),
      driver: pgliteDriver(pg),
    })
    const query = db
      .selectFrom("prices")
      .select("id")
      .where(({ prices }) => prices.price.gt(greatest(1, 1.5) as Expression<any>))
    expect(await query.many()).toEqual([{ id: 2 }])
    const { sql: text, params } = query.toSQL()
    const plan = await pg.query<{ "QUERY PLAN": string }>(`EXPLAIN ${text}`, [...params])
    expect(plan.rows.map((r) => r["QUERY PLAN"]).join("\n")).toContain("Index Cond")
  } finally {
    await pg.exec("RESET enable_seqscan")
  }
})

it("a date alone under a cast to timestamp does not move with the session", async () => {
  await pg.exec("SET TIME ZONE 'Asia/Tokyo'")
  try {
    const at = new Date("2024-01-01T00:00:00.000Z")
    const rows = await connect()
      .selectFrom("docs")
      .select({
        one: coalesce(at, null).cast("timestamp").cast("text"),
        list: array([at]).cast("timestamp[]").cast("text"),
      })
      .limit(1)
      .many()
    expect(rows).toEqual([{ one: "2024-01-01 00:00:00", list: '{"2024-01-01 00:00:00"}' }])
  } finally {
    await pg.exec("RESET TIME ZONE")
  }
})

it("an array of numbers is compared with an integer column", async () => {
  const rows = await connect()
    .selectFrom("docs")
    .select("id")
    .where(({ docs }) => docs.id.eq(anyOf(array([1, 3]))))
    .orderBy("id")
    .many()
  expect(rows).toEqual([{ id: 1 }, { id: 3 }])
})

describe("jsonb functions on PostgreSQL", () => {
  const ids = async (predicate: "contains" | "containedBy", value: unknown) => {
    const rows = await connect()
      .selectFrom("docs")
      .select("id")
      .where(({ docs }) =>
        predicate === "contains" ? jsonContains(docs.doc, value) : jsonContainedBy(docs.doc, value),
      )
      .orderBy("id")
      .many()
    return rows.map((r) => r.id)
  }

  it("@> does not look inside an array element, unlike MySQL's JSON_CONTAINS", async () => {
    expect(await ids("contains", [1])).toEqual([])
    expect(await ids("contains", { a: 1 })).toEqual([])
    expect(await ids("contains", [{ a: 1 }])).toEqual([2])
    expect(await ids("contains", { a: { b: 1 } })).toEqual([4])
    expect(await ids("containedBy", { a: [2, 1, 3] })).toEqual([3])
  })

  it("the key operators, ||, #- and jsonb_set", async () => {
    const row = await connect()
      .selectFrom("docs")
      .select(({ docs }) => ({
        has: jsonHasKey(docs.doc, "k"),
        any: jsonHasAnyKey(docs.doc, ["x", "a"]),
        all: jsonHasAllKeys(docs.doc, ["x", "a"]),
        concat: jsonConcat(docs.doc, { a: 1 }),
        removed: jsonDeletePath(docs.doc, ["a", "b"]),
        set: jsonSet(docs.doc, ["a", "b"], "x"),
        nulled: jsonSet(docs.doc, ["a"], null),
        kept: jsonSet(docs.doc, ["z"], 1, { create: false }),
      }))
      .where(({ docs }) => docs.id.eq(4))
      .one()
    expect(row).toEqual({
      has: true,
      any: true,
      all: false,
      concat: { a: 1, k: true },
      removed: { a: { c: 2 }, k: true },
      set: { a: { b: "x", c: 2 }, k: true },
      nulled: { a: null, k: true },
      kept: { a: { b: 1, c: 2 }, k: true },
    })
  })

  it("a GIN index answers @>", async () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: { many_docs: { id: integer().primaryKey(), doc: jsonb().notNull() } },
      }),
      driver: pgliteDriver(pg),
    })
    const query = db
      .selectFrom("many_docs")
      .select("id")
      .where(({ many_docs: t }) => jsonContains(t.doc, { tag: "t42" }))
    expect(await query.many()).toEqual([{ id: 42 }])
    const { sql, params } = query.toSQL()
    const plan = await pg.query<{ "QUERY PLAN": string }>(`EXPLAIN ${sql}`, [...params])
    expect(plan.rows.map((r) => r["QUERY PLAN"]).join("\n")).toContain(
      "Bitmap Index Scan on many_docs_doc",
    )
  })
})

describe("full-text helpers on PostgreSQL", () => {
  it("web syntax, rank and headline", async () => {
    const rows = await connect()
      .selectFrom("docs")
      .select(({ docs }) => {
        const search = textSearch([docs.body], "fox -quick", { mode: "web", language: "english" })
        return {
          id: docs.id,
          rank: textRank(search),
          h: highlight(docs.body, search, { start: "<b class=x>", stop: "</b>" }),
        }
      })
      .where(({ docs }) =>
        textSearch([docs.body], "fox -quick", { mode: "web", language: "english" }),
      )
      .many()
    expect(rows).toEqual([
      {
        id: 2,
        rank: expect.any(Number),
        h: "a <b class=x>fox</b> and a <b class=x>fox</b> and a dog",
      },
    ])
    expect(rows[0]!.rank).toBeGreaterThan(0)
  })

  it("the better match has the larger rank", async () => {
    const rows = await connect()
      .selectFrom("docs")
      .select("id")
      .where(({ docs }) => textSearch([docs.body], "fox", { language: "english" }))
      .orderBy(({ docs }) =>
        textRank(textSearch([docs.body], "fox", { language: "english" })).desc(),
      )
      .many()
    expect(rows).toEqual([{ id: 2 }, { id: 1 }])
  })
})

describe("numbers, dates and collations on PostgreSQL", () => {
  it("trunc of a double precision, random and dateDiff are numbers", async () => {
    const to = new Date("2025-01-01T00:00:00.000Z")
    const rows = await connect()
      .selectFrom("docs")
      .select(({ docs }) => ({
        t: trunc(docs.score, 1),
        day: dateDiff("day", docs.at, to),
        month: dateDiff("month", docs.at, to),
        back: dateDiff("year", to, docs.at),
        r: random(),
      }))
      .orderBy("id")
      .limit(3)
      .many()
    const r = expect.any(Number)
    expect(rows).toEqual([
      { t: 1.2, day: 1, month: 1, back: -1, r },
      { t: -1.2, day: 307, month: 11, back: -1, r },
      { t: null, day: 0, month: 0, back: 0, r },
    ])
  })

  it('collate("C") orders by code point', async () => {
    await pg.exec(
      "CREATE TABLE names (name text NOT NULL); INSERT INTO names VALUES ('b'), ('A'), ('a'), ('B')",
    )
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({ tables: { names: { name: text().notNull() } } }),
      driver: pgliteDriver(pg),
    })
    const rows = await db
      .selectFrom("names")
      .select("name")
      .orderBy(({ names }) => names.name.collate("C").asc())
      .many()
    expect(rows.map((r) => r.name)).toEqual(["A", "B", "a", "b"])
  })
})
