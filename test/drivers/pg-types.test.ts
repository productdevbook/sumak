import { getTypeParser } from "pg-types"
import { describe, expect, it } from "vitest"

import { arrayCodec, bigintCodec, vectorCodec } from "../../src/schema/codec.ts"
import { text as textColumn, timestamp } from "../../src/schema/column.ts"

const parse = (oid: number, value: string): unknown => getTypeParser(oid, "text")(value)

describe("what node-postgres hands the codecs, per type", () => {
  it("arrays of types it knows are parsed to arrays", () => {
    expect(parse(1009, '{a,"b c"}')).toEqual(["a", "b c"])
    expect(parse(1007, "{1,NULL,3}")).toEqual([1, null, 3])
    expect(parse(1007, "{{1,2},{3,4}}")).toEqual([
      [1, 2],
      [3, 4],
    ])
  })

  it("int8[] elements stay strings, which the bigint codec reads", () => {
    const parsed = parse(1016, "{1,9007199254740993}")
    expect(parsed).toEqual(["1", "9007199254740993"])
    expect(arrayCodec(bigintCodec, 1).decode(parsed, "pg")).toEqual([1n, 9007199254740993n])
  })

  it.each([
    ["inet", 869, "192.168.0.1/24"],
    ["cidr", 650, "10.0.0.0/8"],
    ["macaddr", 829, "08:00:2b:01:02:03"],
    ["tsvector", 3614, "'a' 'b'"],
    ["int4range", 3904, "[1,5)"],
    ["int8range", 3926, "[1,5)"],
    ["numrange", 3906, "[1.5,2.5)"],
    ["tsrange", 3908, '["2024-01-01 00:00:00","2024-02-01 00:00:00")'],
    ["tstzrange", 3910, '["2024-01-01 00:00:00+00","2024-02-01 00:00:00+00")'],
    ["daterange", 3912, "[2024-01-01,2024-02-01)"],
  ])("%s is the text PostgreSQL prints", (_name, oid, value) => {
    expect(parse(oid, value)).toBe(value)
  })

  it("a type added by an extension (citext, vector, geometry) has no parser: text", () => {
    for (const oid of [16385, 16999, 70000]) {
      expect(parse(oid, "[1,2,3]")).toBe("[1,2,3]")
    }
    expect(vectorCodec(3).decode(parse(16999, "[1,2,3]"), "pg")).toEqual([1, 2, 3])
  })

  it("an array of an extension type is text, which the array codec parses", () => {
    const parsed = parse(16386, '{Xy,"z W",NULL}')
    expect(parsed).toBe('{Xy,"z W",NULL}')
    expect(arrayCodec(undefined, 1).decode(parsed, "pg")).toEqual(["Xy", "z W", null])
  })

  it("timestamp[] is parsed to local-time Dates, which is why the adapter asks for text", () => {
    expect(parse(1115, '{"2024-01-02 03:04:05"}')).toEqual([expect.any(Date)])
    const codec = timestamp().array()._def.codec!
    expect(codec.decode('{"2024-01-02 03:04:05"}', "pg")).toEqual([
      new Date("2024-01-02T03:04:05.000Z"),
    ])
    expect(textColumn()._def.codec).toBeUndefined()
  })
})
