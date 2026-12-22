import { describe, expect, expectTypeOf, it } from "vitest"

import { InvalidParameterError, ResultDecodeError } from "../../src/errors.ts"
import {
  datemultirange,
  daterange,
  int4multirange,
  int4range,
  int8multirange,
  int8range,
  nummultirange,
  numrange,
  tsmultirange,
  tsrange,
  tstzmultirange,
  tstzrange,
} from "../../src/pg.ts"
import type { BoundedRange, Range, RangeInput } from "../../src/pg.ts"
import type { InferInsertModel, InferSelectModel, Writable } from "../../src/schema/types.ts"

const object = { mode: "object" } as const
const codecs = {
  int4range: int4range(object)._def.codec!,
  int8range: int8range(object)._def.codec!,
  numrange: numrange(object)._def.codec!,
  tsrange: tsrange(object)._def.codec!,
  tstzrange: tstzrange(object)._def.codec!,
  daterange: daterange(object)._def.codec!,
  int4multirange: int4multirange(object)._def.codec!,
  tstzmultirange: tstzmultirange(object)._def.codec!,
}

const january = new Date("2024-01-01T00:00:00.000Z")
const february = new Date("2024-02-01T10:30:00.000Z")

describe("the range factories", () => {
  it("are text without a mode, for ranges and multiranges", () => {
    for (const [factory, type] of [
      [int4range, "int4range"],
      [int4multirange, "int4multirange"],
      [int8multirange, "int8multirange"],
      [nummultirange, "nummultirange"],
      [tsmultirange, "tsmultirange"],
      [tstzmultirange, "tstzmultirange"],
      [datemultirange, "datemultirange"],
    ] as const) {
      expect(factory()._def).toMatchObject({ dataType: type, isNotNull: false })
      expect(factory()._def.codec).toBeUndefined()
      expect(factory({ mode: "string" })._def.codec).toBeUndefined()
      expect(factory(object)._def.dataType).toBe(type)
      expect(factory(object)._def.codec?.name).toBe(type)
    }
  })

  it("type the value by the mode", () => {
    const table = {
      a: tstzrange(),
      b: tstzrange({ mode: "object" }).notNull(),
      c: int8range({ mode: "object" }),
      d: datemultirange({ mode: "object" }).notNull(),
    }
    expectTypeOf<InferSelectModel<typeof table>>().toEqualTypeOf<{
      a: string | null
      b: Range<Date>
      c: Range<bigint> | null
      d: BoundedRange<string>[]
    }>()
    type Insert = InferInsertModel<typeof table>
    expectTypeOf<Insert["b"]>().toEqualTypeOf<Writable<RangeInput<Date | string>>>()
    const value: RangeInput<number> = { from: 1, to: null }
    expect(value).toBeDefined()
    // @ts-expect-error an open end is null, never left out
    const missing: RangeInput<number> = { from: 1 }
    expect(missing).toBeDefined()
    // @ts-expect-error the ends of the empty range do not exist
    const wrong: RangeInput<number> = { empty: true, from: 1, to: 2, bounds: "[)" }
    expect(wrong).toBeDefined()
  })
})

describe("a range in object mode", () => {
  it.each([
    ["int4range", { from: 1, to: 5 }, "[1,5)"],
    ["int4range", { from: 1, to: 5, bounds: "[]" }, "[1,5]"],
    ["int4range", { from: null, to: 5, bounds: "()" }, "(,5)"],
    ["int4range", { from: null, to: null }, "[,)"],
    ["int4range", { empty: true }, "empty"],
    [
      "int8range",
      { from: 9007199254740993n, to: 9007199254740995n },
      "[9007199254740993,9007199254740995)",
    ],
    ["numrange", { from: "1.50", to: 2.5, bounds: "(]" }, "(1.50,2.5]"],
    ["tsrange", { from: january, to: null }, "[2024-01-01T00:00:00.000Z,)"],
    [
      "tstzrange",
      { from: january, to: "2024-02-01T12:30:00+02:00" },
      "[2024-01-01T00:00:00.000Z,2024-02-01T10:30:00.000Z)",
    ],
    ["daterange", { from: "2024-01-01", to: february }, "[2024-01-01,2024-02-01)"],
    ["int4multirange", [], "{}"],
    [
      "int4multirange",
      [
        { from: 1, to: 3 },
        { from: 5, to: null },
      ],
      "{[1,3),[5,)}",
    ],
  ] as const)("%s writes value %#", (type, value, text) => {
    expect(codecs[type].encode(value, "pg")).toBe(text)
  })

  it.each([
    ["int4range", "[1,5)", { from: 1, to: 5, bounds: "[)" }],
    ["int4range", "(,)", { from: null, to: null, bounds: "()" }],
    ["int4range", "empty", { empty: true }],
    ["int8range", "[9007199254740993,)", { from: 9007199254740993n, to: null, bounds: "[)" }],
    ["numrange", "(1.50,2.5]", { from: "1.50", to: "2.5", bounds: "(]" }],
    [
      "tsrange",
      '["2024-01-01 00:00:00","2024-02-01 10:30:00")',
      { from: january, to: february, bounds: "[)" },
    ],
    ["tstzrange", '["2024-01-01 02:00:00+02",)', { from: january, to: null, bounds: "[)" }],
    [
      "daterange",
      "[2024-01-01,2024-02-01)",
      { from: "2024-01-01", to: "2024-02-01", bounds: "[)" },
    ],
    ["int4multirange", "{}", []],
    [
      "int4multirange",
      "{[1,3),[5,)}",
      [
        { from: 1, to: 3, bounds: "[)" },
        { from: 5, to: null, bounds: "[)" },
      ],
    ],
    [
      "tstzmultirange",
      '{["2024-01-01 00:00:00+00","2024-02-01 10:30:00+00")}',
      [{ from: january, to: february, bounds: "[)" }],
    ],
  ] as const)("%s reads %s", (type, text, value) => {
    expect(codecs[type].decode(text, "pg")).toEqual(value)
  })

  it.each([
    ["int4range", "[1,5)"],
    ["int4range", {}],
    ["int4range", { from: 1 }],
    ["int4range", { from: undefined, to: 5 }],
    ["int4range", { from: 1, to: 5, bounds: "[1,2),(" }],
    ["int4range", { from: 1, to: 5, empty: true }],
    ["int4range", { empty: false }],
    ["int4range", { from: 1.5, to: 2 }],
    ["int4range", { from: 1, to: 2 ** 31 }],
    ["int4range", [{ from: 1, to: 5 }]],
    ["numrange", { from: Number.NaN, to: null }],
    ["numrange", { from: "1,2)", to: null }],
    ["tstzrange", { from: "2024-01-01", to: null }],
    ["tstzrange", { from: new Date(Number.NaN), to: null }],
    ["daterange", { from: "2024-13-01", to: null }],
    ["int4multirange", { from: 1, to: 5 }],
    ["int4multirange", [{ empty: true }]],
    ["int4multirange", [null]],
  ] as const)("%s refuses to write %j", (type, value) => {
    expect(() => codecs[type].encode(value, "pg")).toThrow(InvalidParameterError)
  })

  it.each([
    ["int4range", 5],
    ["int4range", ""],
    ["int4range", "[1,5"],
    ["int4range", "[1,5) "],
    ["int4range", "1,5"],
    ["tstzrange", '["2024-01-01 00:00:00+00",infinity)'],
    ["daterange", "[-infinity,2024-01-01)"],
    ["int4multirange", "{[1,3)"],
    ["int4multirange", "{[1,3),}"],
    ["int4multirange", "[1,3)"],
  ] as const)("%s refuses to read %j", (type, value) => {
    expect(() => codecs[type].decode(value, "pg")).toThrow(ResultDecodeError)
  })
})
