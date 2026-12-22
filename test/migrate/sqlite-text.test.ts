import { describe, expect, it } from "vitest"

import {
  collationOf,
  columnTexts,
  deferrableKeys,
  isAutoincrement,
  outline,
  tableParts,
  undeclarableClauses,
} from "../../src/migrate/sqlite-text.ts"

const TABLE = `CREATE TABLE "t (x" (
  /* the user's id, */ id integer PRIMARY KEY AUTOINCREMENT,
  -- it's a comment, with (
  "full ""name" text DEFAULT 'a, b' COLLATE NOCASE,
  c integer GENERATED ALWAYS AS (id + 1) STORED,
  CHECK (c > 0)
)`

describe("reading a CREATE TABLE text", () => {
  it("blanks literals, comments and parentheses at the same length", () => {
    const text = "a /* it's */ 'b' (c) -- d'\ne"
    expect(outline(text)).toBe("a                ( )       e")
    expect(outline(text)).toHaveLength(text.length)
    expect(outline("a -- 'open")).toBe("a         ")
  })

  it("finds each column behind comments that hold quotes and commas", () => {
    const texts = columnTexts(TABLE)
    expect([...texts.keys()]).toEqual(["id", 'full "name', "c"])
    expect(texts.get("c")).toContain("GENERATED ALWAYS AS (id + 1) STORED")
  })

  it("sees AUTOINCREMENT after a comment with a quote, and not inside one", () => {
    expect(isAutoincrement(TABLE)).toBe(true)
    expect(isAutoincrement("CREATE TABLE t (/* AUTOINCREMENT */ id integer)")).toBe(false)
    expect(isAutoincrement("CREATE TABLE t (id integer DEFAULT 'AUTOINCREMENT')")).toBe(false)
  })

  it("reads the collation of a column", () => {
    const texts = columnTexts(TABLE)
    expect(collationOf(texts.get('full "name')!)).toBe("NOCASE")
    expect(collationOf(texts.get("id")!)).toBeUndefined()
    expect(collationOf('a text COLLATE "rtrim"')).toBe("rtrim")
    expect(collationOf("a text COLLATE binary")).toBe("binary")
    expect(collationOf("a text COLLATE [my coll] NOT NULL")).toBe("my coll")
    expect(collationOf("a text COLLATE 'rtrim'")).toBe("rtrim")
    expect(collationOf("a text DEFAULT 'COLLATE NOCASE'")).toBeUndefined()
  })

  it("tells a table constraint from a column of the same name", () => {
    const parts = tableParts(
      'CREATE TABLE t ("check" int, unique_id int, UNIQUE("check"), check (1))',
    )
    expect(parts.map((p) => p.column)).toEqual(["check", "unique_id", undefined, undefined])
  })

  it.each([
    ["a int REFERENCES p", [{ columns: ["a"] }]],
    [
      "a int REFERENCES p DEFERRABLE",
      [{ columns: ["a"], deferrable: { initiallyDeferred: false } }],
    ],
    [
      "a int REFERENCES p /* x */ deferrable  initially\ndeferred",
      [{ columns: ["a"], deferrable: { initiallyDeferred: true } }],
    ],
    [
      "a int REFERENCES p NOT  DEFERRABLE INITIALLY DEFERRED",
      [{ columns: ["a"], deferrable: false }],
    ],
    [
      'a int, "b,c" int, CONSTRAINT k FOREIGN KEY (a, "b,c") REFERENCES p (x, y) DEFERRABLE INITIALLY IMMEDIATE',
      [{ columns: ["a", "b,c"], deferrable: { initiallyDeferred: false } }],
    ],
    ["a text DEFAULT 'REFERENCES p DEFERRABLE'", []],
  ])("reads the deferral of the foreign keys of (%s)", (body, keys) => {
    expect(deferrableKeys(`CREATE TABLE t (${body})`)).toEqual(keys)
  })

  it.each([
    ["a int REFERENCES p DEFERRABLE", []],
    [
      "a int NOT NULL ON CONFLICT IGNORE UNIQUE on conflict replace",
      ["ON CONFLICT IGNORE", "ON CONFLICT REPLACE"],
    ],
    ["a int UNIQUE ON CONFLICT ABORT", []],
    ["a text DEFAULT 'DEFERRABLE' CHECK (a <> 'ON CONFLICT IGNORE')", []],
    ["a text COLLATE NOCASE", []],
  ])("reads the clauses of %j", (definition, clauses) => {
    expect(undeclarableClauses(definition)).toEqual(clauses)
  })
})
