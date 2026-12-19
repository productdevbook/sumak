import { describe, expect, it } from "vitest"

import { param } from "../../src/ast/expression.ts"
import { placeholder } from "../../src/builder/compiled.ts"
import { InvalidParameterError } from "../../src/errors.ts"
import {
  bigintCodec,
  booleanCodec,
  dateCodec,
  jsonCodec,
  timestampCodec,
} from "../../src/schema/codec.ts"
import { insertNode } from "../helpers/nodes.ts"
import { dialects } from "../query/fixture.ts"

const withParam = (value: unknown, codec?: Parameters<typeof param>[2], column?: string) => ({
  ...insertNode("t", ["a"], null),
  values: [[param(0, value, codec, column)]],
})

const printed = (name: keyof typeof dialects, node: ReturnType<typeof withParam>) =>
  dialects[name].createPrinter().print(node)

describe("a parameter node with a codec", () => {
  it.each([
    ["pg", true],
    ["mysql", true],
    ["sqlite", 1],
    ["mssql", true],
  ] as const)("encodes a boolean on %s", (name, wire) => {
    expect(printed(name, withParam(true, booleanCodec)).params).toEqual([wire])
  })

  it.each([
    ["pg", "1970-01-01T00:00:00.000Z"],
    ["mysql", "1970-01-01 00:00:00.000"],
    ["sqlite", "1970-01-01T00:00:00.000Z"],
    ["mssql", "1970-01-01T00:00:00.000"],
  ] as const)("encodes a Date on %s", (name, wire) => {
    expect(printed(name, withParam(new Date(0), timestampCodec)).params).toEqual([wire])
  })

  it.each(["pg", "mysql", "sqlite", "mssql"] as const)(
    "keeps a bigint beyond 2^53 whole on %s",
    (name) => {
      expect(printed(name, withParam(9007199254740993n, bigintCodec)).params).toEqual([
        "9007199254740993",
      ])
    },
  )

  it.each(["pg", "mysql", "sqlite", "mssql"] as const)("writes JSON text on %s", (name) => {
    expect(printed(name, withParam({ a: 1 }, jsonCodec)).params).toEqual(['{"a":1}'])
    expect(printed(name, withParam([1, 2], jsonCodec)).params).toEqual(["[1,2]"])
  })

  it("names the column when the value does not fit", () => {
    expect(() => printed("pg", withParam("2024-02-30", dateCodec, "users.born"))).toThrow(
      new InvalidParameterError({
        position: 1,
        message: '"users.born" takes a YYYY-MM-DD string or a Date',
      }),
    )
  })

  it("checks what the codec returned against the parameter list", () => {
    const wrong = { name: "wrong", encode: () => ({}) as never, decode: (value: unknown) => value }
    expect(() => printed("pg", withParam(true, wrong))).toThrow("unsupported type object")
  })

  it("leaves null alone", () => {
    expect(printed("sqlite", withParam(null, booleanCodec)).params).toEqual([null])
  })
})

describe("a parameter node without one", () => {
  it("encodes by the JavaScript type", () => {
    expect(printed("sqlite", withParam(true)).params).toEqual([1])
    expect(printed("sqlite", withParam(new Date(0))).params).toEqual(["1970-01-01T00:00:00.000Z"])
    expect(printed("mysql", withParam(new Date(0))).params).toEqual(["1970-01-01 00:00:00.000"])
    expect(printed("pg", withParam(true)).params).toEqual([true])
    expect(printed("pg", withParam("a")).params).toEqual(["a"])
    expect(printed("pg", withParam(5n)).params).toEqual(["5"])
  })

  it("still refuses an object", () => {
    expect(() => printed("pg", withParam({ a: 1 }))).toThrow(InvalidParameterError)
  })
})

describe("a placeholder with a codec", () => {
  it("keeps the codec on the marker the compiled query fills", () => {
    const [marker] = printed("sqlite", withParam(placeholder("flag"), booleanCodec, "t.a"))
      .params as [{ name: string; codec: unknown; column: string }]
    expect(marker.name).toBe("flag")
    expect(marker.codec).toBe(booleanCodec)
    expect(marker.column).toBe("t.a")
  })
})
