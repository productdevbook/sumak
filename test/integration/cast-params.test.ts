import { expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { arrayContains, coalesce, sum } from "../../src/pg.ts"
import { integer, jsonb, text, timestamp, uuid, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

const mood = namedEnum("mood", ["sad", "ok"])
const schema = defineSchema({
  enums: { mood },
  tables: {
    items: {
      id: uuid().primaryKey(),
      name: varchar(5),
      mood: mood.column(),
      count: integer(),
      at: timestamp(),
      doc: jsonb<{ a: number }>(),
      tags: text().array(),
    },
  },
})
const ID = "0190f3a4-0000-7000-8000-000000000001"

it("PostgreSQL takes the casts castParams adds, and keeps the length of a column", async () => {
  const pg = await sharedPglite()
  await pg.exec(`
    CREATE TYPE mood AS ENUM ('sad', 'ok');
    CREATE TABLE items (id uuid PRIMARY KEY, name varchar(5), mood mood, count int, at timestamp, doc jsonb, tags text[]);
  `)
  const plain = pgliteDriver(pg)
  const driver = { ...plain, capabilities: { ...plain.capabilities, castParams: true } }
  const db = sumak({ dialect: pgDialect(), schema, driver })
  const at = new Date("2026-01-02T03:04:05.678Z")
  const row = { id: ID, name: "abc", mood: "ok" as const, count: 3, at, doc: { a: 1 }, tags: ["x"] }
  await db.insertInto("items").values(row).exec()
  const tooLong = db.update("items").set({ name: "abcdef" }).allRows()
  await expect(tooLong.exec()).rejects.toMatchObject({ nativeCode: "22001" })
  const found = await db
    .selectFrom("items")
    .selectAll()
    .where(({ items }) => items.id.in([ID]))
    .where(({ items }) => items.at.eq(at))
    .where(({ items }) => arrayContains(items.tags, ["x"]))
    .where(({ items }) => coalesce(items.mood, "sad").eq("ok"))
    .where(({ items }) => items.doc.distinctFrom(null))
    .many()
  expect(found).toEqual([row])
  const totals = await db
    .selectFrom("items")
    .select("name")
    .groupBy("name")
    .having(({ items }) => sum(items.count).gt(2.5))
    .many()
  expect(totals).toEqual([{ name: "abc" }])
})
