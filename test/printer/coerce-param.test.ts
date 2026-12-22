import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { RowCountCodec, booleanCodec, dateCodec } from "../../src/schema/codec.ts"

const dialects = {
  pg: pgDialect(),
  mysql: mysqlDialect(),
  sqlite: sqliteDialect(),
  mssql: mssqlDialect(),
} as const

describe.each(Object.entries(dialects))("coerceParam on %s", (name, dialect) => {
  const { coerceParam } = dialect.createPrinter()

  it("passes text and finite numbers", () => {
    for (const value of ["", "a", 0, -1.5, 2 ** 53]) expect(coerceParam(value)).toBe(value)
    expect(Object.is(coerceParam(-0), -0)).toBe(true)
  })

  it("refuses what no driver binds, with its position", () => {
    for (const value of [Number.NaN, Infinity, -Infinity]) {
      expect(() => coerceParam(value, 3)).toThrow(`parameter 3 has unsupported value ${value}`)
    }
    expect(() => coerceParam(undefined, 2)).toThrow("parameter 2 has unsupported type undefined")
    expect(() => coerceParam({}, 2)).toThrow("parameter 2 has unsupported type object")
  })

  it("converts the other plain values", () => {
    expect(coerceParam(null)).toBeNull()
    expect(coerceParam(5n)).toBe("5")
    expect(coerceParam(true)).toBe(name === "sqlite" ? 1 : true)
  })

  it("asks the codec about text and numbers too", () => {
    expect(coerceParam("2024-01-02", 1, dateCodec)).toBe("2024-01-02")
    expect(() => coerceParam("yesterday", 1, dateCodec, "day")).toThrow('"day" takes a YYYY-MM-DD')
    expect(() => coerceParam(-1, 1, new RowCountCodec("limit()"))).toThrow()
    expect(coerceParam(false, 1, booleanCodec)).toBe(name === "sqlite" ? 0 : false)
  })
})
