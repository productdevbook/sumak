import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { bigint, boolean, integer, json, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
) => BetterSqlite3Database & { close(): void }

const schema = defineSchema({
  tables: {
    items: {
      id: integer().primaryKey(),
      active: boolean(),
      createdAt: timestamp(),
      meta: json<{ a: number }>(),
      big: bigint(),
    },
  },
})

let raw: BetterSqlite3Database & { close(): void }

beforeEach(() => {
  raw = new Database(":memory:")
  raw.exec(
    "create table items (id integer primary key, active integer, createdAt text, meta text, big integer)",
  )
})

afterEach(() => raw.close())

const dbOf = () => sumak({ dialect: sqliteDialect(), driver: betterSqlite3Driver(raw), schema })

describe("better-sqlite3 with column codecs", () => {
  it("inserts a boolean, a Date and an object, which better-sqlite3 cannot bind as they are", async () => {
    const db = dbOf()
    await db
      .insertInto("items")
      .values({ id: 1, active: true, createdAt: new Date(0), meta: { a: 1 } })
      .exec()
    expect(raw.prepare("select active, createdAt, meta from items").all()).toEqual([
      { active: 1, createdAt: "1970-01-01T00:00:00.000Z", meta: '{"a":1}' },
    ])
  })

  it("reads them back as a boolean, a Date and an object", async () => {
    const db = dbOf()
    await db
      .insertInto("items")
      .values({ id: 1, active: false, createdAt: new Date(5), meta: { a: 2 } })
      .exec()
    expect(await db.selectFrom("items").selectAll().one()).toEqual({
      id: 1,
      active: false,
      createdAt: new Date(5),
      meta: { a: 2 },
      big: null,
    })
  })

  it("filters with a boolean and a Date", async () => {
    const db = dbOf()
    await db
      .insertInto("items")
      .values([
        { id: 1, active: true, createdAt: new Date(10) },
        { id: 2, active: false, createdAt: new Date(20) },
      ])
      .exec()
    const rows = await db
      .selectFrom("items")
      .select("id")
      .where(({ items }) => items.active.eq(true))
      .where(({ items }) => items.createdAt.lt(new Date(15)))
      .many()
    expect(rows).toEqual([{ id: 1 }])
  })

  it("keeps a bigint beyond 2^53 whole, writing and reading", async () => {
    const db = dbOf()
    await db.insertInto("items").values({ id: 1, big: 9007199254740993n }).exec()
    expect(raw.prepare("select cast(big as text) as big from items").all()).toEqual([
      { big: "9007199254740993" },
    ])
    expect(await db.selectFrom("items").select("big").one()).toEqual({ big: 9007199254740993n })
    const hit = await db
      .selectFrom("items")
      .select("id")
      .where(({ items }) => items.big.eq(9007199254740993n))
      .many()
    expect(hit).toEqual([{ id: 1 }])
  })

  it("returns a small bigint as a bigint and the other integers as numbers", async () => {
    const db = dbOf()
    await db.insertInto("items").values({ id: 3, big: 5n }).exec()
    expect(await db.selectFrom("items").select("id", "big").one()).toEqual({ id: 3, big: 5n })
  })
})
