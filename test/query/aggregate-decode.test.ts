import { describe, expect, it } from "vitest"

import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Driver, Row } from "../../src/driver/types.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { ResultDecodeError } from "../../src/errors.ts"
import {
  avg as pgAvg,
  count as pgCount,
  jsonAgg as pgJsonAgg,
  min as pgMin,
  sum as pgSum,
} from "../../src/pg.ts"
import { integer, json, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import {
  jsonAgg as sqliteJsonAgg,
  jsonBuildObject,
  count as sqliteCount,
} from "../../src/sqlite.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"
import { mockDriver } from "../helpers/driver.ts"

const schema = defineSchema({
  tables: {
    items: {
      id: serial().primaryKey(),
      name: text(),
      raw: text(),
      qty: integer(),
      doc: json<{ a: number }>(),
    },
  },
})

const rowsDriver = (rows: Row[], dialect: SQLDialect = "pg"): Driver =>
  mockDriver(dialect, {
    async query() {
      return rows
    },
    async execute() {
      return { affected: 0 }
    },
  })

describe("count, sum and avg on node-postgres, which returns int8 and numeric as strings", () => {
  const db = (rows: Row[]) => sumak({ dialect: pgDialect(), driver: rowsDriver(rows), schema })

  it("count() is a number", async () => {
    const rows = await db([{ n: "3" }])
      .selectFrom("items")
      .select({ n: pgCount() })
      .many()
    expect(rows).toEqual([{ n: 3 }])
  })

  it("count() stays a number where the driver returns one", async () => {
    const rows = await db([{ n: 3 }])
      .selectFrom("items")
      .select({ n: pgCount() })
      .many()
    expect(rows).toEqual([{ n: 3 }])
  })

  it("sum() and avg() are numbers, null stays null", async () => {
    const rows = await db([
      { s: "12", a: "2.5" },
      { s: null, a: null },
    ])
      .selectFrom("items")
      .select(({ items }) => ({ s: pgSum(items.qty), a: pgAvg(items.qty) }))
      .many()
    expect(rows).toEqual([
      { s: 12, a: 2.5 },
      { s: null, a: null },
    ])
  })

  it("count() beyond 2^53 throws instead of rounding", async () => {
    await expect(
      db([{ n: "9007199254740993" }])
        .selectFrom("items")
        .select({ n: pgCount() })
        .many(),
    ).rejects.toThrow(ResultDecodeError)
  })

  it("min() and max() take the codec of their column", async () => {
    const withDates = defineSchema({
      tables: { e: { id: serial().primaryKey(), at: timestamp() } },
    })
    const mm = sumak({
      dialect: pgDialect(),
      driver: rowsDriver([{ first: "2024-01-01 00:00:00" }]),
      schema: withDates,
    })
    const rows = await mm
      .selectFrom("e")
      .select(({ e }) => ({ first: pgMin(e.at) }))
      .many()
    expect(rows).toEqual([{ first: new Date("2024-01-01T00:00:00Z") }])
  })
})

describe("JSON-valued expressions", () => {
  it("are left alone where the driver already parsed them (pg and mysql)", async () => {
    for (const dialect of [pgDialect(), mysqlDialect()]) {
      const db = sumak({
        dialect,
        driver: rowsDriver([{ tags: ["a", "b"], s: '"x"' }], dialect.name),
        schema,
      })
      const rows = await db
        .selectFrom("items")
        .select(({ items }) => ({ tags: pgJsonAgg(items.name), s: pgJsonAgg(items.raw) }))
        .many()
      expect(rows).toEqual([{ tags: ["a", "b"], s: '"x"' }])
    }
  })

  const Database = async () =>
    new ((await import("better-sqlite3" as any)).default as new (
      p: string,
    ) => BetterSqlite3Database & {
      close(): void
    })(":memory:")

  it("are parsed on better-sqlite3, and a text column holding [1] stays a string", async () => {
    const raw = await Database()
    raw.exec(
      "create table items (id integer primary key, name text, raw text, qty integer, doc json)",
    )
    raw.exec("insert into items (name, raw) values ('a', '[1]'), ('b', '[1]')")
    const db = sumak({ dialect: sqliteDialect(), driver: betterSqlite3Driver(raw), schema })
    const row = await db
      .selectFrom("items")
      .select(({ items }) => ({ tags: sqliteJsonAgg(items.name), n: sqliteCount() }))
      .one()
    expect(row).toEqual({ tags: ["a", "b"], n: 2 })
    const plain = await db.selectFrom("items").select("raw").first()
    expect(plain).toEqual({ raw: "[1]" })
    const built = await db
      .selectFrom("items")
      .select(({ items }) => ({ o: jsonBuildObject({ n: items.name }) }))
      .first()
    expect(built).toEqual({ o: { n: "a" } })
    raw.close()
  })

  it("throws a SumakError naming the column when the text is not JSON", async () => {
    const db = sumak({
      dialect: sqliteDialect(),
      driver: rowsDriver([{ tags: "[oops" }], "sqlite"),
      schema,
    })
    try {
      await db
        .selectFrom("items")
        .select(({ items }) => ({ tags: sqliteJsonAgg(items.name) }))
        .many()
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(ResultDecodeError)
      expect((error as ResultDecodeError).column).toBe("tags")
      expect((error as ResultDecodeError).message).toContain('column "tags"')
    }
  })
})
