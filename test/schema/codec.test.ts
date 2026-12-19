import { describe, expect, it } from "vitest"

import { InvalidParameterError, ResultDecodeError } from "../../src/errors.ts"
import type { Codec } from "../../src/schema/codec.ts"
import { encodeParam } from "../../src/schema/codec.ts"
import {
  ColumnBuilder,
  bigint,
  boolean,
  bytea,
  date,
  integer,
  json,
  jsonb,
  numeric,
  text,
  time,
  timestamp,
  timestamptz,
  uuid,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"
import { dialects } from "../query/fixture.ts"

const NAMES: readonly SQLDialect[] = ["pg", "mysql", "sqlite", "mssql"]
const codecOf = (column: { _def: { codec?: Codec } }): Codec => column._def.codec!

describe("a column factory's default codec", () => {
  it("is set on the factories that need one and on no other", () => {
    const withCodec = [
      boolean(),
      timestamp(),
      timestamptz(),
      date(),
      time(),
      uuid(),
      json(),
      jsonb(),
      bigint(),
      numeric(10, 2),
    ]
    for (const column of withCodec) expect(column._def.codec).toBeDefined()
    for (const column of [text(), integer(), bytea()]) expect(column._def.codec).toBeUndefined()
  })

  it("stays on the column through every modifier", () => {
    const column = boolean().notNull().defaultTo(true).comment("x")
    expect(column._def.codec?.name).toBe("boolean")
  })
})

describe("encode", () => {
  const at = new Date("2024-03-10T03:04:05.678Z")

  it.each([
    ["pg", "2024-03-10T03:04:05.678Z", "2024-03-10T03:04:05.678Z"],
    ["mysql", "2024-03-10 03:04:05.678", "2024-03-10 03:04:05.678"],
    ["sqlite", "2024-03-10T03:04:05.678Z", "2024-03-10T03:04:05.678Z"],
    ["mssql", "2024-03-10T03:04:05.678", "2024-03-10T03:04:05.678Z"],
  ] as const)("a Date as %s text, in UTC whatever the process zone", (dialect, plain, zoned) => {
    expect(codecOf(timestamp()).encode(at, dialect)).toBe(plain)
    expect(codecOf(timestamptz()).encode(at, dialect)).toBe(zoned)
  })

  it("accepts an ISO string with an offset and normalises it to UTC", () => {
    expect(codecOf(timestamp()).encode("2024-03-10T06:04:05.678+03:00", "pg")).toBe(
      "2024-03-10T03:04:05.678Z",
    )
  })

  it("refuses a string without an offset, an invalid Date and a number", () => {
    const codec = codecOf(timestamp())
    for (const value of ["2024-03-10 03:04:05", "yesterday", new Date("nope"), 5 as never]) {
      expect(() => codec.encode(value, "pg")).toThrow(InvalidParameterError)
    }
  })

  it("writes a Date to a date column as its UTC day", () => {
    expect(codecOf(date()).encode(new Date("2024-03-10T23:59:59Z"), "pg")).toBe("2024-03-10")
    expect(codecOf(date()).encode("2024-03-10", "pg")).toBe("2024-03-10")
    expect(() => codecOf(date()).encode("2024-02-30", "pg")).toThrow(
      "takes a YYYY-MM-DD string or a Date",
    )
  })

  it("makes a boolean 1 or 0 on SQLite and leaves it alone elsewhere", () => {
    const codec = codecOf(boolean())
    expect([true, false].map((v) => codec.encode(v, "sqlite"))).toEqual([1, 0])
    for (const dialect of ["pg", "mysql", "mssql"] as const) {
      expect(codec.encode(true, dialect)).toBe(true)
    }
  })

  it("writes a bigint as its decimal string, past 2^53 too", () => {
    const codec = codecOf(bigint())
    expect(codec.encode(9007199254740993n, "pg")).toBe("9007199254740993")
    expect(codec.encode(5, "sqlite")).toBe("5")
    expect(codec.encode("-12", "mysql")).toBe("-12")
    for (const bad of [1.5, "1e3", "abc", true as never]) {
      expect(() => codec.encode(bad, "pg")).toThrow(InvalidParameterError)
    }
  })

  it("writes a JSON column as JSON text, a string too", () => {
    const codec = codecOf(json())
    expect(codec.encode({ a: [1] }, "sqlite")).toBe('{"a":[1]}')
    expect(codec.encode([1, 2], "pg")).toBe("[1,2]")
    expect(codec.encode("123", "pg")).toBe('"123"')
    expect(() => codec.encode(new Map(), "pg")).toThrow("takes a value JSON can hold")
    expect(() => codec.encode({ n: 1n }, "pg")).toThrow("takes a value JSON can hold")
  })
})

describe("encodeParam", () => {
  it("never hands null or undefined to a codec", () => {
    const seen: unknown[] = []
    const spy: Codec = {
      name: "spy",
      encode: (value) => {
        seen.push(value)
        return "x"
      },
      decode: (value) => value,
    }
    expect(encodeParam(null, spy, "pg", 1, undefined)).toBeNull()
    expect(encodeParam(undefined, spy, "pg", 1, undefined)).toBeUndefined()
    expect(seen).toEqual([])
    expect(encodeParam(1, spy, "pg", 1, undefined)).toBe("x")
  })

  it("names the column in the error and no value", () => {
    try {
      encodeParam("2024-02-30", codecOf(date()), "pg", 2, "users.born")
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidParameterError)
      expect((error as InvalidParameterError).message).toBe(
        '"users.born" takes a YYYY-MM-DD string or a Date',
      )
      expect((error as InvalidParameterError).position).toBe(2)
    }
    expect(() => encodeParam("x", codecOf(date()), "pg", 3, undefined)).toThrow(
      "parameter 3 takes a YYYY-MM-DD string or a Date",
    )
  })

  it("encodes by the JavaScript type when no column is behind the value", () => {
    expect(encodeParam(true, undefined, "sqlite", 1, undefined)).toBe(1)
    expect(encodeParam(true, undefined, "pg", 1, undefined)).toBe(true)
    expect(encodeParam(new Date(0), undefined, "sqlite", 1, undefined)).toBe(
      "1970-01-01T00:00:00.000Z",
    )
    expect(encodeParam(new Date(0), undefined, "mysql", 1, undefined)).toBe(
      "1970-01-01 00:00:00.000",
    )
    expect(encodeParam("a", undefined, "pg", 1, undefined)).toBe("a")
  })
})

describe("what an encode may return", () => {
  const bad: Codec = {
    name: "bad",
    encode: () => ({}) as never,
    decode: (value) => value,
  }
  const schema = defineSchema({
    tables: {
      t: {
        id: integer().primaryKey(),
        v: new ColumnBuilder<string | null>("text", { codec: bad }),
      },
    },
  })

  it("is checked against the parameter list: an object throws SUMAK_PARAM_TYPE", () => {
    const db = sumak({ dialect: dialects.pg, schema }) as any
    try {
      db.insertInto("t").values({ id: 1, v: "x" }).toSQL()
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidParameterError)
      expect((error as InvalidParameterError).code).toBe("SUMAK_PARAM_TYPE")
    }
  })
})

describe("decode", () => {
  it("reads a boolean from the number MySQL and SQLite return", () => {
    const codec = codecOf(boolean())
    expect([0, 1, 2, 1n, 0n].map((v) => codec.decode(v, "sqlite"))).toEqual([
      false,
      true,
      true,
      true,
      false,
    ])
    expect(codec.decode(true, "pg")).toBe(true)
    expect(() => codec.decode("yes", "mysql")).toThrow(ResultDecodeError)
  })

  it("reads a timestamp from the text a driver returns, as UTC", () => {
    const codec = codecOf(timestamp())
    const want = new Date("2024-03-10T03:04:05.678Z")
    expect(codec.decode("2024-03-10 03:04:05.678", "pg")).toEqual(want)
    expect(codec.decode("2024-03-10 03:04:05.678123", "pg")).toEqual(want)
    expect(codec.decode("2024-03-10T03:04:05.678Z", "sqlite")).toEqual(want)
    expect(codec.decode("2024-03-10 06:04:05.678+03", "pg")).toEqual(want)
    expect(codec.decode(want, "mysql")).toBe(want)
    expect(codec.decode("2024-03-10 03:04:05", "sqlite")).toEqual(new Date("2024-03-10T03:04:05Z"))
  })

  it("refuses infinity and text that is not a timestamp", () => {
    const codec = codecOf(timestamp())
    expect(() => codec.decode("infinity", "pg")).toThrow(ResultDecodeError)
    expect(() => codec.decode("later", "pg")).toThrow(ResultDecodeError)
    expect(() => codec.decode(12, "sqlite")).toThrow(ResultDecodeError)
  })

  it("reads a date as YYYY-MM-DD, from text or from a Date", () => {
    const codec = codecOf(date())
    expect(codec.decode("2024-03-10", "pg")).toBe("2024-03-10")
    expect(codec.decode(new Date("2024-03-10T00:00:00Z"), "mssql")).toBe("2024-03-10")
    expect(codec.decode("2024-03-10T00:00:00.000Z", "sqlite")).toBe("2024-03-10")
  })

  it("reads a time on SQL Server from the Date tedious returns", () => {
    expect(codecOf(time()).decode(new Date("1970-01-01T07:08:09.123Z"), "mssql")).toBe(
      "07:08:09.123",
    )
  })

  it("lower-cases a uuid on SQL Server only", () => {
    const codec = codecOf(uuid())
    expect(codec.decode("ABC", "mssql")).toBe("abc")
    expect(codec.decode("ABC", "pg")).toBe("ABC")
  })

  it("parses JSON where the client returns text and nowhere else", () => {
    const codec = codecOf(json())
    expect(codec.decode('{"a":1}', "sqlite")).toEqual({ a: 1 })
    expect(codec.decode('{"a":1}', "mssql")).toEqual({ a: 1 })
    expect(codec.decode('"a"', "pg")).toBe('"a"')
    expect(codec.decode({ a: 1 }, "mysql")).toEqual({ a: 1 })
    expect(() => codec.decode("{", "sqlite")).toThrow(ResultDecodeError)
  })

  it("reads a bigint from a number, a string or a bigint", () => {
    const codec = codecOf(bigint())
    expect(codec.decode(5, "sqlite")).toBe(5n)
    expect(codec.decode("9007199254740993", "pg")).toBe(9007199254740993n)
    expect(codec.decode(9007199254740993n, "sqlite")).toBe(9007199254740993n)
    expect(() => codec.decode(1.5, "sqlite")).toThrow(ResultDecodeError)
  })

  it("reads bigint({ mode: 'number' }) as a number and refuses past 2^53", () => {
    const codec = codecOf(bigint({ mode: "number" }))
    expect(codec.decode("42", "pg")).toBe(42)
    expect(codec.decode(42n, "sqlite")).toBe(42)
    expect(() => codec.decode("9007199254740993", "pg")).toThrow(ResultDecodeError)
    try {
      codec.decode(9007199254740993n, "sqlite")
      expect.unreachable()
    } catch (error) {
      expect((error as ResultDecodeError).code).toBe("SUMAK_RESULT_DECODE")
      expect((error as ResultDecodeError).codec).toBe("bigint:number")
      expect((error as ResultDecodeError).message).not.toContain("9007199254740993")
    }
  })

  it("reads numeric as a string and numeric({ mode: 'number' }) as a number", () => {
    const text = codecOf(numeric(10, 2))
    expect(text.decode("12.50", "pg")).toBe("12.50")
    expect(text.decode("12.50", "mysql")).toBe("12.50")
    expect(text.decode(12.5, "sqlite")).toBe("12.50")
    expect(text.decode(12.5, "mssql")).toBe("12.50")
    expect(() => text.decode(12345678901234.56, "sqlite")).toThrow(ResultDecodeError)
    const number = codecOf(numeric({ mode: "number" }))
    expect(number.decode("12.50", "pg")).toBe(12.5)
    expect(number.decode(12.5, "sqlite")).toBe(12.5)
  })

  it("skips the dialects on which a codec is the identity", () => {
    expect(codecOf(boolean()).passes?.decode).toEqual(["pg", "mssql"])
    expect(codecOf(json()).passes?.decode).toEqual(["pg", "mysql"])
  })
})

describe("decode(encode(x)) round trip", () => {
  const now = new Date("2024-05-06T07:08:09.123Z")
  const cases: readonly [string, Codec, unknown][] = [
    ["boolean", codecOf(boolean()), true],
    ["timestamp", codecOf(timestamp()), now],
    ["timestamptz", codecOf(timestamptz()), now],
    ["date", codecOf(date()), "2024-05-06"],
    ["bigint", codecOf(bigint()), 9007199254740993n],
    ["json", codecOf(json()), { a: [1, { b: null }] }],
    ["numeric", codecOf(numeric(10, 2)), "12.50"],
    ["uuid", codecOf(uuid()), "123e4567-e89b-12d3-a456-426614174000"],
  ]

  for (const dialect of NAMES) {
    it.each(cases)(`${dialect}: %s`, (_name, codec, value) => {
      const wire = codec.encode(value, dialect)
      const readBack = readsAs(codec, wire, dialect)
      expect(codec.decode(readBack, dialect)).toEqual(value)
    })
  }

  /** What the driver gives back for a wire value, after the adapter's normalisation. */
  function readsAs(codec: Codec, wire: unknown, dialect: SQLDialect): unknown {
    if (codec.name === "boolean" && (dialect === "mysql" || dialect === "sqlite")) {
      return wire === true ? 1 : wire === false ? 0 : wire
    }
    if (codec.name === "json" && (dialect === "pg" || dialect === "mysql")) {
      return JSON.parse(wire as string)
    }
    if (codec.name === "numeric" && (dialect === "sqlite" || dialect === "mssql")) {
      return Number(wire)
    }
    if (codec.name === "bigint" && dialect === "sqlite") return BigInt(wire as string)
    if (codec.name === "bigint" && dialect === "mysql") return wire
    return wire
  }
})
