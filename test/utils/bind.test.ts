import { describe, expect, it } from "vitest"

import { Bound, bindParam, unwrapBound } from "../../src/utils/bind.ts"

const dialects = ["pg", "mysql", "sqlite", "mssql"] as const

describe("bindParam", () => {
  it.each(dialects)("passes plain values on %s", (dialect) => {
    const date = new Date("2026-01-02T03:04:05Z")
    const bytes = new Uint8Array([1, 2])
    expect(bindParam(null, 1, dialect)).toBeNull()
    expect(bindParam("a", 1, dialect)).toBe("a")
    expect(bindParam(true, 1, dialect)).toBe(true)
    expect(bindParam(0, 1, dialect)).toBe(0)
    expect(bindParam(-1.5, 1, dialect)).toBe(-1.5)
    expect(bindParam(date, 1, dialect)).toBe(date)
    expect(bindParam(bytes, 1, dialect)).toBe(bytes)
  })

  it("turns a bigint into its decimal string", () => {
    expect(bindParam(9007199254740993n, 1, "pg")).toBe("9007199254740993")
  })

  it.each(dialects)("refuses objects and arrays on %s", (dialect) => {
    const message =
      "parameter 2 has unsupported type object; a json column takes objects through the schema, otherwise use sql.json()"
    expect(() => bindParam({ a: 1 }, 2, dialect)).toThrow(message)
    expect(() => bindParam([1, 2], 2, dialect)).toThrow(message)
    expect(() => bindParam(Object.create(null), 2, dialect)).toThrow(message)
    expect(() => bindParam(new Map(), 2, dialect)).toThrow(message)
  })

  it.each(dialects)("refuses non-finite numbers and an invalid Date on %s", (dialect) => {
    expect(() => bindParam(Number.NaN, 1, dialect)).toThrow("parameter 1 has unsupported value NaN")
    expect(() => bindParam(Infinity, 1, dialect)).toThrow(
      "parameter 1 has unsupported value Infinity",
    )
    expect(() => bindParam(-Infinity, 1, dialect)).toThrow("unsupported value -Infinity")
    expect(() => bindParam(new Date("x"), 1, dialect)).toThrow("unsupported value Invalid Date")
  })

  it.each(dialects)("refuses undefined, symbols and functions on %s", (dialect) => {
    expect(() => bindParam(undefined, 3, dialect)).toThrow(
      "parameter 3 has unsupported type undefined",
    )
    expect(() => bindParam(Symbol("s"), 1, dialect)).toThrow("unsupported type symbol")
    expect(() => bindParam(() => 1, 1, dialect)).toThrow("unsupported type function")
  })

  it("points a query value at scalar()", () => {
    const query = { build: () => ({}) }
    expect(() => bindParam(query, 1, "pg")).toThrow("pass a subquery through scalar()")
  })

  it("binds JSON text for a json value on every dialect", () => {
    for (const dialect of dialects) {
      expect(bindParam(new Bound("json", { a: [1, null] }), 1, dialect)).toBe('{"a":[1,null]}')
    }
    expect(() => bindParam(new Bound("json", undefined), 4, "pg")).toThrow("parameter 4")
  })

  it("binds an array on pg only, and checks its elements", () => {
    expect(bindParam(new Bound("array", [1, "a", null, [2n]]), 1, "pg")).toEqual([
      1,
      "a",
      null,
      ["2"],
    ])
    for (const dialect of ["mysql", "sqlite", "mssql"] as const) {
      expect(() => bindParam(new Bound("array", [1]), 1, dialect)).toThrow(/not supported in/)
    }
    expect(() => bindParam(new Bound("array", [{ a: 1 }]), 1, "pg")).toThrow(
      "unsupported type object",
    )
    expect(() => bindParam(new Bound("array", "x"), 1, "pg")).toThrow("sql.array() takes an array")
  })

  it("unwrapBound gives back what was wrapped", () => {
    expect(unwrapBound(new Bound("json", 5))).toBe(5)
    expect(unwrapBound(5)).toBe(5)
  })
})
