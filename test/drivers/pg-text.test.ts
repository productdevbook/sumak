import { describe, expect, it } from "vitest"

import { pgBytes, pgText } from "../../src/drivers/pg-text.ts"
import { parseArrayLiteral } from "../../src/schema/codec.ts"

describe("pgText", () => {
  it.each([
    [null, null],
    [undefined, null],
    ['it\'s {a} \\ "b"', 'it\'s {a} \\ "b"'],
    ["", ""],
    [true, "true"],
    [-1.5, "-1.5"],
    [9007199254740993n, "9007199254740993"],
    [new Date("2024-02-29T10:20:30.123Z"), "2024-02-29T10:20:30.123Z"],
    [new Uint8Array([0, 15, 255]), "\\x000fff"],
    [{ a: [1] }, '{"a":[1]}'],
  ])("case %#", (value, text) => {
    expect(pgText(value)).toBe(text)
  })

  it("writes arrays as literals the server reads back", () => {
    expect(pgText([])).toBe("{}")
    expect(pgText([1, null, true])).toBe('{"1",NULL,"true"}')
    expect(
      pgText([
        [1, 2],
        [3, 4],
      ]),
    ).toBe('{{"1","2"},{"3","4"}}')
    expect(pgText([new Uint8Array([1])])).toBe('{"\\\\x01"}')
    const texts = ["", "NULL", "a,b", '"', "\\", "{}", "é\n"]
    expect(parseArrayLiteral("text[]", pgText(texts)!)).toEqual(texts)
  })
})

describe("pgBytes", () => {
  it("is the hex form", () => {
    expect(pgBytes(new Uint8Array())).toBe("\\x")
    expect(pgBytes(new Uint8Array([1, 171]))).toBe("\\x01ab")
  })
})
