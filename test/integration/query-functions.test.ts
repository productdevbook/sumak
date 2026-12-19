import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import * as f from "../../src/query/functions.ts"
import { queryRoot } from "../../src/query/select.ts"
import type { QueryRoot } from "../../src/query/select.ts"
import { values } from "../../src/query/sources.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { tables } from "../query/functions-fixture.ts"
import type { DB } from "../query/functions-fixture.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite
let q: QueryRoot<DB>

beforeEach(async () => {
  pg = await sharedPglite()
  await pg.exec(`
    CREATE TABLE events (
      id serial PRIMARY KEY, name text NOT NULL, label text, score integer,
      points integer NOT NULL, active boolean NOT NULL, at timestamp, doc jsonb
    );
    INSERT INTO events (name, label, score, points, active, at, doc) VALUES
      ('alpha', NULL, 5, 10, true, '2024-03-01', '{"a": 1}'),
      ('beta', 'b', NULL, 20, false, '2025-06-15', '{"a": 2}'),
      ('gamma', 'g', 7, 30, true, NULL, NULL),
      ('delta', NULL, 9, 40, true, '2024-01-01', '{"a": 4}');
  `)
  const db = sumak({
    dialect: pgDialect({ version: 19 }),
    driver: pgliteDriver(pg),
    schema: defineSchema({ tables }),
  })
  q = queryRoot<DB>({
    dialect: pgDialect({ version: 19 }),
    compile: (node) => db.compile(node),
    executor: db,
  })
})

describe("functions against PostgreSQL", () => {
  it("aggregates", async () => {
    const row = await q
      .selectFrom("events")
      .select(({ events: e }) => ({
        n: f.count(),
        total: f.sum(e.score),
        longest: f.max(e.name),
        labelled: f.count(e.label),
      }))
      .one()
    expect(row).toEqual({ n: 4, total: 21, longest: "gamma", labelled: 2 })
  })

  it("coalesce and upper handle NULL", async () => {
    const rows = await q
      .selectFrom("events")
      .select(({ events: e }) => ({ label: f.coalesce(e.label, "none"), shout: f.upper(e.label) }))
      .orderBy("label")
      .many()
    expect(rows).toEqual([
      { label: "b", shout: "B" },
      { label: "g", shout: "G" },
      { label: "none", shout: null },
      { label: "none", shout: null },
    ])
  })

  it("window functions", async () => {
    const rows = await q
      .selectFrom("events")
      .select(({ events: e }) => ({
        id: e.id,
        rank: f.rowNumber().over({ partitionBy: [e.active], orderBy: [e.points.desc()] }),
        before: f.lag(e.points, 1, 0).over({ orderBy: [e.id] }),
      }))
      .orderBy("id")
      .many()
    expect(rows).toEqual([
      { id: 1, rank: 3, before: 0 },
      { id: 2, rank: 1, before: 10 },
      { id: 3, rank: 2, before: 20 },
      { id: 4, rank: 1, before: 30 },
    ])
  })

  it("CASE, ordered STRING_AGG, FILTER and percentiles", async () => {
    const sizes = await q
      .selectFrom("events")
      .select(({ events: e }) => ({
        size: f.case_().when(e.points.gt(15), "big").else_("small").end(),
      }))
      .orderBy("size")
      .many()
    expect(sizes.map((r) => r.size)).toEqual(["big", "big", "big", "small"])

    const row = await q
      .selectFrom("events")
      .select(({ events: e }) => ({
        names: f.stringAgg(e.name, ",").orderBy(e.name.desc()),
        active: f.count().filter(e.active.eq(true)),
        median: f.percentileCont(0.5).withinGroup(e.points.asc()),
      }))
      .one()
    expect(row).toEqual({ names: "gamma,delta,beta,alpha", active: 3, median: 25 })
  })

  it("dates, strings and JSON", async () => {
    const early = await q
      .selectFrom("events")
      .select("id")
      .where(({ events: e }) => f.extract("year", e.at).eq(2024))
      .orderBy("id")
      .many()
    expect(early).toEqual([{ id: 1 }, { id: 4 }])

    const first = await q
      .selectFrom("events")
      .select(({ events: e }) => ({
        masked: f.regexpReplace(e.name, "[aeiou]", "_", "g"),
        a: f.jsonValue(e.doc, "$.a"),
        object: f.jsonBuildObject({ id: e.id, name: e.name }),
      }))
      .where(({ events: e }) => e.id.eq(1))
      .first()
    expect(first).toEqual({ masked: "_lph_", a: "1", object: { id: 1, name: "alpha" } })
  })

  it("arrays", async () => {
    const ids = await q
      .selectFrom("events")
      .select("id")
      .where(({ events: e }) => e.id.eq(f.anyOf([1, 4])))
      .orderBy("id")
      .many()
    expect(ids).toEqual([{ id: 1 }, { id: 4 }])

    const agg = await q
      .selectFrom("events")
      .select(({ events: e }) => ({ ids: f.arrayAgg(e.id) }))
      .one()
    expect(agg.ids).toEqual([1, 2, 3, 4])

    const size = await q
      .selectFrom("events")
      .select(({ events: e }) => ({ size: f.arrayLength(f.array([e.id, 2])) }))
      .first()
    expect(size).toEqual({ size: 2 })
  })

  it("VALUES joined to a table, with a cast for the bound numbers", async () => {
    const rows = await q
      .selectFrom("events")
      .innerJoin(
        values(
          "v",
          [
            { id: 1, tag: "x" },
            { id: 3, tag: "y" },
          ],
          { cast: { id: "integer" } },
        ),
        ({ events, v }) => v.id.eq(events.id),
      )
      .select(({ events, v }) => ({ name: events.name, tag: v.tag }))
      .orderBy("name")
      .many()
    expect(rows).toEqual([
      { name: "alpha", tag: "x" },
      { name: "gamma", tag: "y" },
    ])
  })

  it("a recursive CTE", async () => {
    const rows = await q
      .withRecursive(
        "nums",
        q
          .selectFrom("events")
          .select(({ events: e }) => ({ n: f.coalesce(e.score, 0) }))
          .where(({ events: e }) => e.id.eq(1)),
        (self) =>
          self
            .selectFrom("nums")
            .select(({ nums }) => ({ n: nums.n.add(1) }))
            .where(({ nums }) => nums.n.lt(8)),
      )
      .selectFrom("nums")
      .select("n")
      .orderBy("n")
      .many()
    expect(rows.map((r) => r.n)).toEqual([5, 6, 7, 8])
  })

  it("cursor pagination walks the table", async () => {
    const page1 = await q
      .selectFrom("events")
      .select("id")
      .cursor(({ events }) => events.id, { limit: 2 })
      .many()
    const page2 = await q
      .selectFrom("events")
      .select("id")
      .cursor(({ events }) => events.id, { after: page1.at(-1)!.id, limit: 2 })
      .many()
    const back = await q
      .selectFrom("events")
      .select("id")
      .cursor(({ events }) => events.id, { before: 3, limit: 5 })
      .many()
    const two = await q
      .selectFrom("events")
      .select("id")
      .cursor(({ events }) => [events.active.desc(), events.id], { after: [true, 3], limit: 5 })
      .many()
    expect([page1, page2, back, two]).toEqual([
      [{ id: 1 }, { id: 2 }],
      [{ id: 3 }, { id: 4 }],
      [{ id: 1 }, { id: 2 }],
      [{ id: 4 }, { id: 2 }],
    ])
  })

  it("$if applies a change only when asked", async () => {
    const wanted = true
    const rows = await q
      .selectFrom("events")
      .select("id")
      .$if(wanted, (b) => b.where(({ events: e }) => e.active.eq(false)))
      .many()
    expect(rows).toEqual([{ id: 2 }])
  })
})
