import { describe, expect, it } from "vitest"

import { printCopy } from "../../src/printer/copy-statement.ts"
import { copyField } from "../../src/printer/copy.ts"

describe("copyField()", () => {
  it.each([
    [null, "\\N"],
    [undefined, "\\N"],
    ["", ""],
    ["\\N", "\\\\N"],
    ["\\.", "\\\\."],
    ["a\tb\nc\rd\\e", "a\\tb\\nc\\rd\\\\e"],
    ["é 🙂", "é 🙂"],
    [true, "t"],
    [false, "f"],
    [1.5, "1.5"],
    [9007199254740993n, "9007199254740993"],
    [new Date(0), "1970-01-01T00:00:00.000Z"],
    [new Uint8Array([0, 10, 255]), "\\\\x000aff"],
    [[], "{}"],
    [[1, null, "NULL"], '{"1",NULL,"NULL"}'],
    [[["a"], ["b"]], '{{"a"},{"b"}}'],
    [['say "hi"', "a,b\n", "c\\d"], '{"say \\\\"hi\\\\"","a,b\\n","c\\\\\\\\d"}'],
  ])("writes a value as COPY reads it (%#)", (value, text) => {
    expect(copyField(value)).toBe(text)
  })
})

describe("printCopy()", () => {
  it("quotes the table and the columns", () => {
    const sql = printCopy({
      type: "insert",
      table: { type: "table_ref", schema: "app", name: 'od"d' },
      columns: ["id", "Name"],
      values: [],
      returning: [],
      ctes: [],
    })
    expect(sql).toBe('COPY "app"."od""d" ("id", "Name") FROM STDIN')
  })
})
