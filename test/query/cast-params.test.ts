import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { arrayContains, coalesce, max, sum } from "../../src/pg.ts"
import { val } from "../../src/query/expression.ts"
import type { Expression } from "../../src/query/expression.ts"
import {
  integer,
  jsonb,
  numeric,
  text,
  timestamptz,
  uuid,
  varchar,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"

const mood = namedEnum("mood", ["sad", "ok"])
const schema = defineSchema({
  enums: [mood],
  tables: {
    items: {
      id: uuid().primaryKey(),
      name: varchar(5),
      mood: mood.column(),
      price: numeric(10, 2),
      count: integer(),
      at: timestamptz(),
      doc: jsonb<{ a: number }>(),
      tags: text().array(),
    },
  },
})
const open = (castParams: boolean, inList: "values" | "array" = "values") =>
  sumak({
    dialect: pgDialect(),
    schema,
    inList,
    driver: mockDriver(
      "pg",
      { query: async () => [], execute: async () => ({ affected: 0 }) },
      { castParams },
    ),
  })
const db = open(true)
const ID = "0190f3a4-0000-7000-8000-000000000001"

describe("a driver that declares castParams", () => {
  it("gets every written value with a cast to its column, without the length", () => {
    const insert = db
      .insertInto("items")
      .values({
        id: ID,
        name: "a",
        mood: "ok",
        price: "1.50",
        count: null,
        doc: { a: 1 },
        tags: ["x"],
      })
      .onConflict(["id"])
      .doUpdate({ mood: "sad" })
      .toSQL()
    expect(insert.sql).toBe(
      'INSERT INTO "items" ("id", "name", "mood", "price", "count", "doc", "tags") VALUES ($1::uuid, $2::varchar, $3::mood, $4::numeric, $5::int4, $6::jsonb, $7::text[]) ON CONFLICT ("id") DO UPDATE SET "mood" = $8::mood',
    )
    expect(
      db
        .update("items")
        .set({ at: new Date(0), name: null })
        .allRows()
        .toSQL().sql,
    ).toBe('UPDATE "items" SET "at" = $1::timestamptz, "name" = $2::varchar')
  })

  it("gets a cast in every branch of a MERGE", () => {
    const { sql } = db
      .mergeInto("items")
      .using("items", "s", ({ items, s }) => items.id.eq(s.id))
      .whenMatched()
      .update({ mood: "ok" })
      .whenNotMatched()
      .insert({ id: ID, mood: "sad" })
      .toSQL()
    expect(sql).toContain('SET "mood" = $1::mood')
    expect(sql).toContain("VALUES ($2::uuid, $3::mood)")
  })

  const from = () => db.selectFrom("items").select("id")

  it.each([
    ["=", () => from().where(({ items }) => items.id.eq(ID)), '("id" = $1::uuid)'],
    [
      "IN",
      () => from().where(({ items }) => items.id.in([ID, ID])),
      '("id" IN ($1::uuid, $2::uuid))',
    ],
    [
      "BETWEEN",
      () => from().where(({ items }) => items.price.between("1", "2")),
      '("price" BETWEEN $1::numeric AND $2::numeric)',
    ],
    [
      "IS DISTINCT FROM",
      () => from().where(({ items }) => items.id.distinctFrom(ID)),
      '("id" IS DISTINCT FROM $1::uuid)',
    ],
    [
      "@>",
      () => from().where(({ items }) => arrayContains(items.tags, ["x"])),
      '("tags" @> $1::text[])',
    ],
    [
      "coalesce()",
      () => from().where(({ items }) => coalesce(items.mood, "ok").eq("sad")),
      '(COALESCE("mood", $1::mood) = $2::mood)',
    ],
    [
      "LIKE, whose pattern is text",
      () => from().where(({ items }) => items.name.like("a%")),
      '("name" LIKE $1)',
    ],
    [
      "arithmetic, for a number given as text",
      () =>
        from().where(({ items }) => {
          const price = items.price as Expression<any>
          return price.add(val<any>("1.5")).gt(price)
        }),
      '(("price" + $1::numeric) > "price")',
    ],
  ])("casts beside %s", (_name, query, where) => {
    expect(query().toSQL().sql).toBe(`SELECT "id" FROM "items" WHERE ${where}`)
  })

  it("casts beside an aggregate, a sum as numeric", () => {
    const { sql } = db
      .selectFrom("items")
      .select("name")
      .groupBy("name")
      .having(({ items }) => max(items.at).gt(new Date(0)).and(sum(items.count).gt(5)))
      .toSQL()
    expect(sql).toContain('(MAX("at") > $1::timestamptz)')
    expect(sql).toMatch(/> \$2::numeric\)/)
    const totals = db
      .selectFrom("items")
      .select(({ items }) => ({ total: sum(items.count) }))
      .as("t")
    expect(
      db
        .selectFrom(totals)
        .select("total")
        .where(({ t }) => t.total.gt(2.5))
        .toSQL().sql,
    ).toBe(
      'SELECT "total" FROM (SELECT SUM("count") AS "total" FROM "items") AS "t" WHERE ("total" > $1::numeric)',
    )
    const some = db
      .selectFrom("items")
      .select("name")
      .groupBy("name")
      .having(({ items }) => coalesce(sum(items.count), 0).gt(2.5))
    expect(some.toSQL().sql).toBe(
      'SELECT "name" FROM "items" GROUP BY "name" HAVING (COALESCE(SUM("count"), $1::numeric) > $2::numeric)',
    )
  })

  it("keeps the one array of inList and of unnest", () => {
    const listed = open(true, "array")
      .selectFrom("items")
      .select("id")
      .where(({ items }) => items.id.in([ID]))
    expect(listed.toSQL().sql).toBe('SELECT "id" FROM "items" WHERE ("id" = ANY($1::uuid[]))')
    const rows = [{ id: ID, mood: "ok" as const }]
    const insert = (on: typeof db) =>
      on.insertInto("items").values(rows, { strategy: "unnest" }).toSQL()
    expect(insert(db)).toEqual(insert(open(false)))
  })

  it("no other driver does", () => {
    const { sql } = open(false)
      .selectFrom("items")
      .select("id")
      .where(({ items }) => items.id.eq(ID))
      .toSQL()
    expect(sql).toBe('SELECT "id" FROM "items" WHERE ("id" = $1)')
  })
})
