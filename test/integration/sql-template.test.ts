import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { now } from "../../src/pg.ts"
import { scalar, val } from "../../src/query/expression.ts"
import { case_, coalesce } from "../../src/query/functions.ts"
import { sql } from "../../src/query/sql.ts"
import {
  boolean,
  bytea,
  char,
  integer,
  jsonb,
  numeric,
  serial,
  text,
  timestamp,
  timestamptz,
  varchar,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

const mood = namedEnum("mood", ["ok", "bad"])
const schema = defineSchema({
  tables: {
    items: {
      id: serial().primaryKey(),
      name: text().notNull(),
      age: integer(),
      active: boolean(),
      at: timestamp(),
      atz: timestamptz(),
      blob: bytea(),
      mood: mood.column(),
      code: varchar(3),
      c: char(2),
      price: numeric(10, 2),
      tags: text().array(),
      data: jsonb(),
    },
  },
  enums: [mood],
})

let pg: PGlite
const make = (inList?: "array") =>
  sumak({
    dialect: pgDialect(),
    schema,
    driver: pgliteDriver(pg),
    ...(inList ? { inList } : {}),
  })
let db: ReturnType<typeof make>

const at = new Date("2026-03-04T05:06:07.089Z")
const row = {
  name: "O'Br\\ien $1 ?",
  age: -5,
  active: true,
  at,
  atz: at,
  blob: new Uint8Array([0, 10, 255]),
  mood: "ok",
  code: "abc",
  c: "a",
  price: "1.50",
  tags: ['q"uote', "back\\slash", "it's", ""],
  data: { k: ["it's", null, 1.5] },
} as const

beforeEach(async () => {
  pg = await sharedPglite()
  await pg.exec(`
    CREATE TYPE mood AS ENUM ('ok', 'bad');
    CREATE TABLE items (id serial PRIMARY KEY, name text NOT NULL, age int, active boolean,
      at timestamp, atz timestamptz, blob bytea, mood mood, code varchar(3), c char(2),
      price numeric(10,2), tags text[], data jsonb)`)
  await pg.refreshArrayTypes()
  db = make()
  await db
    .insertInto("items")
    .values([row as never, { name: "second", age: 7 }])
    .exec()
}, 60000)

describe("templates on PostgreSQL", () => {
  it("runs embedded expressions, lists, JSON and arrays", async () => {
    const rows = await db.raw<{ n: number; id: number }>`
      SELECT ${coalesce(sql.ref("age") as never, 0)} + ${1} AS n, ${sql.id("items", "id")}
      FROM ${sql.id("public", "items")}
      WHERE id IN ${sql.list([1, 2])} AND name = ANY(${sql.array(["second"], "text")})
        AND id = ${scalar(
          db
            .selectFrom("items")
            .select("id")
            .where(({ items }) => items.age.eq(7)),
        )}`.many()
    expect(rows).toEqual([{ n: 8, id: 2 }])
    const json = await db.raw<{ a: number }>`SELECT (${sql.json({ a: 5 })} -> 'a')::int AS a`.many()
    expect(json).toEqual([{ a: 5 }])
  })

  it("runs a SELECT with no FROM and returns typed values", async () => {
    const got = await db
      .select(() => ({
        now: now(),
        one: val(1),
        half: val(1.5),
        yes: val(true),
        at: val(at),
        s: val("x"),
        none: val(null),
      }))
      .one()
    expect(got.now).toBeInstanceOf(Date)
    expect(got).toMatchObject({ one: 1, half: 1.5, yes: true, s: "x", none: null })
    expect(new Date(got.at as Date).getTime()).toBe(at.getTime())
    expect(
      await db
        .select(() => ({ one: val(1) }))
        .where(() => sql<boolean>`false`)
        .many(),
    ).toEqual([])
  })

  it("reads a value beside a timestamp or a text column as that column's type", async () => {
    await pg.exec("SET TIME ZONE 'America/New_York'")
    const first = db.selectFrom("items").where(({ items }) => items.id.eq(1))
    const dates = first
      .select(({ items }) => ({ x: items.at }))
      .union(db.select(() => ({ x: val(at) })) as never)
    expect(await dates.many()).toHaveLength(1)
    const mixed = first.select(({ items }) => ({
      x: case_().when(items.age.gt(0), 1).else_(items.name).end(),
    }))
    expect(await mixed.many()).toEqual([{ x: row.name }])
  })

  it("returns numbers from CASE", async () => {
    const rows = await db
      .selectFrom("items")
      .select(({ items }) => ({ x: case_().when(items.age.gt(0), 1).else_(0).end() }))
      .orderBy("id")
      .many()
    expect(rows).toEqual([{ x: 0 }, { x: 1 }])
  })
})

describe('inList: "array" on PostgreSQL', () => {
  const lists: [keyof typeof row | "id", readonly unknown[]][] = [
    ["id", [1, 2, 9]],
    ["id", []],
    ["age", [-5, null]],
    ["name", [row.name]],
    ["active", [true, false]],
    ["at", [at]],
    ["atz", [at]],
    ["mood", ["ok"]],
    ["code", ["abc", "abcdef"]],
    ["c", ["a", "zz"]],
    ["price", ["1.5", "1.504"]],
  ]
  for (const [column, values] of lists) {
    it(`returns the rows of the value list for ${column} in ${JSON.stringify(values)}`, async () => {
      const arrays = make("array")
      for (const negate of [false, true]) {
        const of = (on: typeof db) =>
          on
            .selectFrom("items")
            .select("id")
            .where(({ items }) => (items as any)[column].in(values, { negate }))
            .orderBy("id")
        expect(of(arrays).toSQL().sql).toMatch(/= ANY|<> ALL/)
        expect(await of(arrays).many()).toEqual(await of(db).many())
      }
    })
  }
})

describe("debug SQL on PostgreSQL", () => {
  it("writes and reads the same rows as the parameterised statement", async () => {
    await pg.exec(
      db
        .insertInto("items")
        .values(row as never)
        .toDebugSQL(),
    )
    const all = (await pg.query("SELECT * FROM items WHERE name <> 'second' ORDER BY id"))
      .rows as Record<string, unknown>[]
    expect(all).toHaveLength(2)
    expect({ ...all[1], id: 1 }).toEqual(all[0])

    for (const inList of [undefined, "array"] as const) {
      const q = make(inList)
        .selectFrom("items")
        .select("id", "name")
        .where(({ items }) => items.atz.eq(at))
        .where(({ items }) => items.at.in([at]))
        .where(({ items }) => items.age.lt(0))
        .where(({ items }) => items.mood.in(["ok"]))
        .orderBy("id")
      expect((await pg.query(q.toDebugSQL())).rows).toEqual(await q.many())
      expect((await pg.query(q.toSQL({ pretty: true }).sql, [...q.toSQL().params])).rows).toEqual(
        await q.many(),
      )
    }
  })
})
