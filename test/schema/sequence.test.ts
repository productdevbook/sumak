import { describe, expect, it } from "vitest"

import { InvalidSchemaError } from "../../src/errors.ts"
import {
  isSequenceDef,
  ownerOf,
  resolveSequence,
  sameSequence,
  sequence,
} from "../../src/schema/sequence.ts"

describe("sequence()", () => {
  it("returns a frozen, branded definition that keeps its options", () => {
    const def = sequence({ start: 1000, cache: 5, cycle: true, as: "integer" })
    expect(isSequenceDef(def)).toBe(true)
    expect(Object.isFrozen(def)).toBe(true)
    expect(def).toMatchObject({ start: 1000, cache: 5, cycle: true, as: "integer" })
    expect(isSequenceDef(sequence())).toBe(true)
    expect(isSequenceDef({ start: 1 })).toBe(false)
  })

  it.each([
    [{ start: 1.5 }, "start must be a safe integer"],
    [{ increment: 0 }, "increment must not be 0"],
    [{ cache: 0 }, "cache must be at least 1"],
    [{ cycle: "yes" }, "cycle must be a boolean"],
    [{ as: "text" }, 'as must be "smallint", "integer" or "bigint"'],
    [{ minValue: 10, maxValue: 5 }, "minValue must not be greater than maxValue"],
    [{ start: 0 }, "start must lie between minValue and maxValue"],
    [{ ownedBy: "invoices" }, 'ownedBy "invoices" must be "<table>.<column>"'],
    [{ startWith: 1 }, 'unknown option "startWith"'],
  ])("refuses %j", (options, message) => {
    expect(() => sequence(options as never)).toThrow(InvalidSchemaError)
    expect(() => sequence(options as never)).toThrow(message)
  })

  it("splits an owner at its last dot, so a namespace stays with the table", () => {
    expect(ownerOf("invoices.id")).toEqual({ table: "invoices", column: "id" })
    expect(ownerOf("billing.invoices.invoiceNo")).toEqual({
      table: "billing.invoices",
      column: "invoiceNo",
    })
  })
})

describe("resolveSequence()", () => {
  it("completes an ascending sequence with PostgreSQL's defaults", () => {
    expect(resolveSequence({})).toEqual({
      dataType: "bigint",
      start: 1n,
      increment: 1n,
      min: 1n,
      max: 9223372036854775808n,
      cache: 1n,
      cycle: false,
    })
  })

  it("starts a descending sequence at its maximum", () => {
    const resolved = resolveSequence({ increment: -2, as: "integer" })
    expect(resolved).toMatchObject({ start: -1n, min: -2147483648n, max: -1n, increment: -2n })
  })

  it("starts at the minimum when only the minimum is given", () => {
    expect(resolveSequence({ minValue: 100, as: "smallint" })).toMatchObject({
      start: 100n,
      max: 32767n,
    })
  })

  it("compares by what the database stores", () => {
    expect(sameSequence({}, { start: 1, increment: 1, cache: 1, cycle: false, as: "bigint" })).toBe(
      true,
    )
    expect(sameSequence({ start: 1000 }, { start: 1000, ownedBy: "t.c" })).toBe(true)
    expect(sameSequence({ start: 1000 }, {})).toBe(false)
    expect(sameSequence({ as: "integer" }, {})).toBe(false)
    expect(sameSequence({ maxValue: 100 }, {})).toBe(false)
  })
})
