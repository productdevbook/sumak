import { describe, expect, it } from "vitest"

import type { SelectNode } from "../../src/ast/nodes.ts"
import { createSelectNode } from "../../src/ast/nodes.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { UnsafeInputError } from "../../src/errors.ts"
import { serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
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

describe("quoteIdentifier is injection-safe with attacker-controlled schema", () => {
  it("pg: embedded double-quote in schema is doubled (escaped), not closing", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey() } } }),
    })
    // Plugin-free — just call compileDDL with a fabricated TableRef
    const bad = 'public"; DROP TABLE users--'
    const printer = db.dialect.createPrinter()
    const node: SelectNode = {
      ...createSelectNode(),
      from: { type: "table_ref", name: "users", schema: bad },
      columns: [{ type: "star" }],
    }
    const r = printer.print(node)
    // Embedded `"` doubled to `""`. The attacker string is trapped inside
    // ONE identifier — the DROP keyword never lives outside the quotes.
    expect(r.sql).toContain('"public""; DROP TABLE users--"')
    // After the final `"` that closes the identifier, DROP must not appear.
    const closingIdx = r.sql.indexOf('"."')
    const tail = r.sql.slice(closingIdx)
    expect(tail).not.toContain("DROP")
  })
})
