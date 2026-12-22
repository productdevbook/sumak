import { describe, expect, it } from "vitest"

import { InvalidParameterError, ResultDecodeError } from "../../src/errors.ts"
import { arrayCodec, bigintCodec, parseArrayLiteral, vectorCodec } from "../../src/schema/codec.ts"
import { Bound } from "../../src/utils/bind.ts"

describe("parseArrayLiteral", () => {
  it.each([
    ["{}", []],
    ["{a,b}", ["a", "b"]],
    ["{1,NULL,3}", ["1", null, "3"]],
    ['{"a b","q\\"x","back\\\\slash"}', ["a b", 'q"x', "back\\slash"]],
    ['{"NULL",""}', ["NULL", ""]],
    [
      "{{1,2},{3,4}}",
      [
        ["1", "2"],
        ["3", "4"],
      ],
    ],
  ])("%s", (text, expected) => {
    expect(parseArrayLiteral("t[]", text)).toEqual(expected)
  })

  it.each(["", "a,b", "{a,b", "{a,,b}", '{"a}', "{a}x"])("rejects %j", (text) => {
    expect(() => parseArrayLiteral("t[]", text)).toThrow(ResultDecodeError)
  })
})

describe("arrayCodec", () => {
  const ints = arrayCodec(bigintCodec, 1)
  const plain = arrayCodec(undefined, 2)

  it("encodes into the array wrapper, element by element, a NULL stays NULL", () => {
    const wire = ints.encode([1n, null, "3"] as never, "pg")
    expect(wire).toBeInstanceOf(Bound)
    expect((wire as unknown as Bound).kind).toBe("array")
    expect((wire as unknown as Bound).value).toEqual(["1", null, "3"])
  })

  it("encodes nested arrays and passes elements with no codec as they are", () => {
    const wire = plain.encode([[1, 2], [3]] as never, "pg") as unknown as Bound
    expect(wire.value).toEqual([[1, 2], [3]])
  })

  it("a value that is not an array is refused", () => {
    expect(() => ints.encode("a" as never, "pg")).toThrow(InvalidParameterError)
  })

  it("decodes an array, an array-like object and PostgreSQL text", () => {
    expect(ints.decode(["1", null], "pg")).toEqual([1n, null])
    expect(ints.decode({ 0: "1", 1: "2" }, "pg")).toEqual([1n, 2n])
    expect(ints.decode("{1,NULL,9007199254740993}", "pg")).toEqual([1n, null, 9007199254740993n])
    expect(plain.decode("{{1,2},{3,4}}", "pg")).toEqual([
      ["1", "2"],
      ["3", "4"],
    ])
  })

  it("a value that is not a list is a decode error naming the column type", () => {
    expect(() => ints.decode(3, "pg")).toThrow(ResultDecodeError)
    expect(() => ints.decode(new Uint8Array(2), "pg")).toThrow(ResultDecodeError)
  })
})

describe("an array of a PostGIS type", () => {
  const places = arrayCodec(undefined, 1, "geometry")
  const nested = arrayCodec(undefined, 2, "geography(Point,4326)")

  it("has a colon between its elements", () => {
    expect(places.encode(["POINT(1 2)", null, 'a"\\'], "pg")).toBe('{"POINT(1 2)":NULL:"a\\"\\\\"}')
    expect(nested.encode([["a", "b"], ["c"]], "pg")).toBe('{{"a":"b"}:{"c"}}')
    expect(places.encode([], "pg")).toBe("{}")
    expect(() => places.encode([{}], "pg")).toThrow(InvalidParameterError)
    expect(places.decode("{0101:NULL:0102}", "pg")).toEqual(["0101", null, "0102"])
    expect(nested.decode("{{01:02}:{03:04}}", "pg")).toEqual([
      ["01", "02"],
      ["03", "04"],
    ])
  })

  it("is read from the list of a client that splits at commas", () => {
    expect(places.decode(["0101:NULL:0102"], "pg")).toEqual(["0101", null, "0102"])
    expect(nested.decode([["01:02"], ["03:04"]], "pg")).toEqual([
      ["01", "02"],
      ["03", "04"],
    ])
    expect(places.decode([], "pg")).toEqual([])
  })
})

describe("vectorCodec", () => {
  const v3 = vectorCodec(3)

  it("encodes the text form and checks the length", () => {
    expect(v3.encode([1, 2.5, -3] as never, "pg")).toBe("[1,2.5,-3]")
    expect(() => v3.encode([1, 2] as never, "pg")).toThrow("takes an array of 3 finite numbers")
    expect(() => v3.encode([1, 2, Number.NaN] as never, "pg")).toThrow(InvalidParameterError)
    expect(() => v3.encode("[1,2,3]" as never, "pg")).toThrow(InvalidParameterError)
  })

  it("decodes the text a driver returns and checks the length", () => {
    expect(v3.decode("[1,2.5,-3]", "pg")).toEqual([1, 2.5, -3])
    expect(v3.decode([1, 2, 3], "pg")).toEqual([1, 2, 3])
    expect(() => v3.decode("[1,2]", "pg")).toThrow(ResultDecodeError)
    expect(() => v3.decode("1,2,3", "pg")).toThrow(ResultDecodeError)
    expect(() => v3.decode("[1,a,3]", "pg")).toThrow(ResultDecodeError)
    expect(() => v3.decode("[1,,3]", "pg")).toThrow(ResultDecodeError)
  })
})
