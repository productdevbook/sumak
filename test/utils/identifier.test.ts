import { describe, expect, it } from "vitest"

import { UnsafeInputError } from "../../src/errors.ts"
import { quoteAlias, quoteIdentifier, quoteTableRef } from "../../src/utils/identifier.ts"

describe("quoteIdentifier", () => {
  it("quotes pg identifiers with double quotes", () => {
    expect(quoteIdentifier("name", "pg")).toBe('"name"')
  })

  it("quotes mysql identifiers with backticks", () => {
    expect(quoteIdentifier("name", "mysql")).toBe("`name`")
  })

  it("quotes sqlite identifiers with double quotes", () => {
    expect(quoteIdentifier("name", "sqlite")).toBe('"name"')
  })

  it("escapes double quotes in pg", () => {
    expect(quoteIdentifier('na"me', "pg")).toBe('"na""me"')
  })

  it("escapes backticks in mysql", () => {
    expect(quoteIdentifier("na`me", "mysql")).toBe("`na``me`")
  })

  it("handles empty string", () => {
    expect(quoteIdentifier("", "pg")).toBe('""')
  })

  it("handles reserved words", () => {
    expect(quoteIdentifier("select", "pg")).toBe('"select"')
    expect(quoteIdentifier("select", "mysql")).toBe("`select`")
  })
})

describe("characters no database takes in a name", () => {
  const dialects = ["pg", "mysql", "sqlite", "mssql"] as const

  it.each(dialects)("%s refuses a NUL in a name, an alias and every part of a table", (dialect) => {
    const message =
      'the identifier "a\\u0000b" holds a NUL character; no database accepts it in a name'
    for (const run of [
      () => quoteIdentifier("a\0b", dialect),
      () => quoteAlias("a\0b", dialect),
      () => quoteTableRef("a\0b", dialect),
      () => quoteTableRef("users", dialect, "a\0b"),
    ]) {
      expect(run).toThrow(UnsafeInputError)
      expect(run).toThrow(message)
    }
  })

  it("MySQL and MariaDB refuse a character above U+FFFF, the others print it", () => {
    for (const run of [
      () => quoteIdentifier("sm\u{1F600}ile", "mysql"),
      () => quoteAlias("sm\u{1F600}ile", "mysql"),
    ]) {
      expect(run).toThrow(UnsafeInputError)
      expect(run).toThrow("MySQL and MariaDB do not accept it in a name")
    }
    expect(quoteIdentifier("sm\u{1F600}ile", "pg")).toBe('"sm\u{1F600}ile"')
    expect(quoteIdentifier("sm\u{1F600}ile", "sqlite")).toBe('"sm\u{1F600}ile"')
    expect(quoteIdentifier("sm\u{1F600}ile", "mssql")).toBe("[sm\u{1F600}ile]")
  })

  it("MySQL takes the characters up to U+FFFF", () => {
    expect(quoteIdentifier("çay_\uFFFD_日本", "mysql")).toBe("`çay_\uFFFD_日本`")
  })
})

describe("quoteTableRef", () => {
  it("quotes simple table name", () => {
    expect(quoteTableRef("users", "pg")).toBe('"users"')
  })

  it("quotes table with schema", () => {
    expect(quoteTableRef("users", "pg", "public")).toBe('"public"."users"')
  })

  it("quotes table with schema in mysql", () => {
    expect(quoteTableRef("users", "mysql", "mydb")).toBe("`mydb`.`users`")
  })
})
