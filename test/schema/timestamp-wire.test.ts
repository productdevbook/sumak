import fc from "fast-check"
import { describe, expect, it } from "vitest"

import { sumak, defineSchema, timestamp, timestamptz } from "../../src/index.ts"
import { mssqlDialect } from "../../src/mssql.ts"
import { mysqlDialect } from "../../src/mysql.ts"
import { pgDialect } from "../../src/pg.ts"
import { timestampWire } from "../../src/schema/codec.ts"
import { sqliteDialect } from "../../src/sqlite.ts"

const DAY = 86_400_000

function expected(date: Date): Record<string, string> {
  const iso = date.toISOString()
  return {
    pg: iso,
    sqlite: iso,
    mysql: `${iso.slice(0, 10)} ${iso.slice(11, 23)}`,
    mssql: iso.slice(0, 23),
    "mssql zoned": iso,
    "mysql zoned": `${iso.slice(0, 10)} ${iso.slice(11, 23)}`,
  }
}

function actual(date: Date): Record<string, string> {
  return {
    pg: timestampWire(date, "pg", false),
    sqlite: timestampWire(date, "sqlite", false),
    mysql: timestampWire(date, "mysql", false),
    mssql: timestampWire(date, "mssql", false),
    "mssql zoned": timestampWire(date, "mssql", true),
    "mysql zoned": timestampWire(date, "mysql", true),
  }
}

describe("timestampWire", () => {
  it.each([
    "1970-01-01T00:00:00.000Z",
    "1969-12-31T23:59:59.999Z",
    "2024-02-29T12:34:56.007Z",
    "2023-02-28T23:59:59.999Z",
    "2023-03-01T00:00:00.000Z",
    "1900-02-28T23:59:59.999Z",
    "1900-03-01T00:00:00.000Z",
    "2000-02-29T00:00:00.050Z",
    "2000-12-31T10:20:30.400Z",
    "0000-01-01T00:00:00.000Z",
    "0000-02-29T01:02:03.004Z",
    "0000-03-01T00:00:00.000Z",
    "0099-12-31T23:59:59.999Z",
    "9999-12-31T23:59:59.999Z",
    "+010000-01-01T00:00:00.000Z",
    "+275760-09-13T00:00:00.000Z",
    "-000001-12-31T23:59:59.999Z",
    "-271821-04-20T00:00:00.000Z",
  ])("writes %s as toISOString() does", (text) => {
    const date = new Date(text)
    expect(date.toISOString()).toBe(text)
    expect(actual(date)).toEqual(expected(date))
  })

  it("agrees with toISOString() on every day of 800 years", () => {
    const wrong: string[] = []
    for (let day = -200_000; day < 100_000; day++) {
      const date = new Date(day * DAY + ((day * 7919) % DAY))
      if (timestampWire(date, "pg", false) !== date.toISOString()) wrong.push(date.toISOString())
    }
    expect(wrong).toEqual([])
  })

  it("agrees with toISOString() on any instant", () => {
    fc.assert(
      fc.property(fc.integer({ min: -8.64e15, max: 8.64e15 }), (time) => {
        expect(actual(new Date(time))).toEqual(expected(new Date(time)))
      }),
    )
    fc.assert(
      fc.property(fc.integer({ min: -62_167_219_200_000, max: 253_402_300_799_999 }), (time) => {
        expect(actual(new Date(time))).toEqual(expected(new Date(time)))
      }),
    )
  })

  it("refuses an invalid date", () => {
    expect(() => timestampWire(new Date(Number.NaN), "pg", false)).toThrow(RangeError)
  })
})

describe("a timestamp column", () => {
  const schema = defineSchema({
    tables: { events: { at: timestamp().notNull(), zoned: timestamptz().notNull() } },
  })
  const at = new Date("2024-02-29T23:59:59.007Z")
  const paramsOn = (dialect: unknown, date = at): unknown[] =>
    (sumak({ dialect: dialect as never, schema }) as any)
      .insertInto("events")
      .values({ at: date, zoned: date })
      .toSQL().params

  it("binds the text of each dialect", () => {
    expect(paramsOn(pgDialect())).toEqual(["2024-02-29T23:59:59.007Z", "2024-02-29T23:59:59.007Z"])
    expect(paramsOn(sqliteDialect())).toEqual([
      "2024-02-29T23:59:59.007Z",
      "2024-02-29T23:59:59.007Z",
    ])
    expect(paramsOn(mysqlDialect())).toEqual(["2024-02-29 23:59:59.007", "2024-02-29 23:59:59.007"])
    expect(paramsOn(mssqlDialect())).toEqual([
      "2024-02-29T23:59:59.007",
      "2024-02-29T23:59:59.007Z",
    ])
  })

  it("refuses an invalid date by the name of the column", () => {
    expect(() => paramsOn(pgDialect(), new Date(Number.NaN))).toThrow(
      /"events\.at" takes a Date or an ISO-8601 string with an offset/,
    )
  })
})
