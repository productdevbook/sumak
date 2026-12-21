import type { PGlite } from "@electric-sql/pglite"
import { beforeAll, describe, expect, it } from "vitest"

import {
  bigint,
  defineSchema,
  integer,
  json,
  jsonb,
  serial,
  sumak,
  text,
  timestamptz,
} from "../../src/index.ts"
import {
  generateSeries,
  jsonElements,
  jsonEntries,
  pgDialect,
  stringSplit,
  unnest,
} from "../../src/pg.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

const schema = defineSchema({
  tables: {
    people: {
      id: serial().primaryKey(),
      name: text().notNull(),
      tags: jsonb<string[]>().notNull(),
      scores: json<number[]>(),
      list: text(),
      bigs: bigint({ mode: "bigint" }).array(),
      days: timestamptz().array(),
    },
    edges: { id: integer().primaryKey(), parentId: integer() },
  },
})

const make = (pg: PGlite) => sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema })
let db: ReturnType<typeof make>

beforeAll(async () => {
  const pg = await sharedPglite()
  await pg.exec(`
    CREATE TABLE people (id int PRIMARY KEY, name text NOT NULL, tags jsonb NOT NULL, scores json, list text, bigs int8[], days timestamptz[]);
    INSERT INTO people VALUES
      (1, 'ann', '["x","y"]', '[3,5]', 'a,b', '{9007199254740993,1}', '{2024-01-02T03:04:05Z}'),
      (2, 'bob', '[]', NULL, NULL, NULL, NULL);
    CREATE TABLE edges (id int PRIMARY KEY, "parentId" int);
    INSERT INTO edges VALUES (1, 3), (2, 1), (3, 2);
    CREATE TABLE events (id int PRIMARY KEY);
  `)
  db = make(pg)
})

describe("table functions on PostgreSQL", () => {
  it("generateSeries() counts, up and down, in and out of a join", async () => {
    const values = async (source: ReturnType<typeof generateSeries>) =>
      (
        await db
          .selectFrom(source.as("d", ["n"]))
          .select("n")
          .many()
      ).map((r) => r.n)
    expect(await values(generateSeries(1, 3))).toEqual([1, 2, 3])
    expect(await values(generateSeries(3, 1))).toEqual([])
    expect(await values(generateSeries(3, 1, -1))).toEqual([3, 2, 1])
    expect(await values(generateSeries(9_999_999_999, 10_000_000_000))).toEqual([
      9_999_999_999, 10_000_000_000,
    ])
    expect(
      await db
        .selectFrom(generateSeries(1, 3).as("d", ["n"]))
        .leftJoin("people", ({ d, people }) => people.id.eq(d.n))
        .select("n", "name")
        .orderBy("n")
        .many(),
    ).toEqual([
      { n: 1, name: "ann" },
      { n: 2, name: "bob" },
      { n: 3, name: null },
    ])
  })

  it("unnest() numbers its elements and keeps their types", async () => {
    expect(
      await db
        .selectFrom(unnest(["a", "b"]).withOrdinality().as("t", ["v", "n"]))
        .select("v", "n")
        .many(),
    ).toEqual([
      { v: "a", n: 1 },
      { v: "b", n: 2 },
    ])
    expect(
      await db
        .selectFrom(unnest([9_007_199_254_740_993n]).as("t", ["v"]))
        .select("v")
        .many(),
    ).toEqual([{ v: 9_007_199_254_740_993n }])
    expect(
      await db
        .selectFrom("people")
        .crossJoinLateral(({ people }) => unnest(people.bigs).as("b", ["big"]))
        .select("name", "big")
        .many(),
    ).toEqual([
      { name: "ann", big: 9_007_199_254_740_993n },
      { name: "ann", big: 1n },
    ])
    expect(
      await db
        .selectFrom("people")
        .crossJoinLateral(({ people }) => unnest(people.days).as("d", ["day"]))
        .select("day")
        .many(),
    ).toEqual([{ day: new Date("2024-01-02T03:04:05Z") }])
  })

  it("jsonElements() reads the column of the table to its left", async () => {
    expect(
      await db
        .selectFrom("people")
        .crossJoinLateral(({ people }) => jsonElements(people.tags, { type: "text" }).as("t"))
        .select("name", "value")
        .many(),
    ).toEqual([
      { name: "ann", value: "x" },
      { name: "ann", value: "y" },
    ])
    expect(
      await db
        .selectFrom("people")
        .leftJoinLateral(({ people }) => jsonElements(people.scores, { type: "integer" }).as("s"))
        .select("name", "value")
        .orderBy("name")
        .orderBy("value")
        .many(),
    ).toEqual([
      { name: "ann", value: 3 },
      { name: "ann", value: 5 },
      { name: "bob", value: null },
    ])
    expect(
      await db
        .selectFrom(jsonElements([1, "a", { b: null }, [true]], { type: "json" }).as("e"))
        .selectAll()
        .many(),
    ).toEqual([{ value: 1 }, { value: "a" }, { value: { b: null } }, { value: [true] }])
    expect(
      await db
        .selectFrom(jsonElements([1.5], { type: "number" }).as("e"))
        .select("value")
        .many(),
    ).toEqual([{ value: 1.5 }])
  })

  it("jsonEntries() and stringSplit()", async () => {
    expect(
      await db
        .selectFrom(jsonEntries({ a: 1, b: [2] }).as("e"))
        .select("key", "value")
        .orderBy("key")
        .many(),
    ).toEqual([
      { key: "a", value: 1 },
      { key: "b", value: [2] },
    ])
    expect(
      await db
        .selectFrom("people")
        .crossJoinLateral(({ people }) => stringSplit(people.list, ",").as("s"))
        .select("name", "value")
        .many(),
    ).toEqual([
      { name: "ann", value: "a" },
      { name: "ann", value: "b" },
    ])
  })
})

describe("WITH options and TABLESAMPLE on PostgreSQL", () => {
  it("runs a materialized CTE with a column list", async () => {
    expect(
      await db
        .with("t", db.selectFrom("people").select("id", "name"), {
          materialized: true,
          columns: ["id", "name"],
        })
        .selectFrom("t")
        .select("name")
        .orderBy("id")
        .many(),
    ).toEqual([{ name: "ann" }, { name: "bob" }])
  })

  it("SEARCH orders the rows and CYCLE stops the loop", async () => {
    const rows = await db
      .withRecursive(
        "tree",
        db
          .selectFrom("edges")
          .select("id")
          .where(({ edges }) => edges.id.eq(1)),
        (self) =>
          self
            .selectFrom("tree")
            .innerJoin("edges", ({ tree, edges }) => edges.parentId.eq(tree.id))
            .select(({ edges }) => ({ id: edges.id })),
        {
          search: { by: ["id"], order: "depth", set: "ord" },
          cycle: { columns: ["id"], set: "is_cycle", using: "path" },
        },
      )
      .selectFrom("tree")
      .select("id", "is_cycle")
      .orderBy("ord")
      .many()
    expect(rows).toEqual([
      { id: 1, is_cycle: false },
      { id: 2, is_cycle: false },
      { id: 3, is_cycle: false },
      { id: 1, is_cycle: true },
    ])
  })

  it("a seed repeats the sample", async () => {
    const sample = (percent: number) =>
      db.tableSample("people", { method: "bernoulli", percent, seed: 42 }).select("id").many()
    expect(await sample(100)).toHaveLength(2)
    expect(await sample(0)).toEqual([])
    expect(await sample(50)).toEqual(await sample(50))
  })
})
