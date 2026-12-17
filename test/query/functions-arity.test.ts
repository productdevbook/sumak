import { describe, expect, it } from "vitest"

import { InvalidExpressionError } from "../../src/errors.ts"
import { column, val } from "../../src/query/expression.ts"
import {
  coalesce,
  concat,
  greatest,
  jsonBuildObject,
  least,
  tuple,
} from "../../src/query/functions.ts"

// Types refuse these calls; the runtime guard is what a caller with an untyped array reaches.
const untyped = { coalesce, concat, greatest, least, jsonBuildObject, tuple } as unknown as Record<
  string,
  (...args: unknown[]) => unknown
>

describe("function arity guards", () => {
  describe("coalesce", () => {
    it("rejects zero args", () => {
      expect(() => untyped.coalesce!()).toThrow(InvalidExpressionError)
      expect(() => untyped.coalesce!()).toThrow(/at least one argument/)
    })
    it("accepts one arg", () => {
      expect(() => coalesce(val<string | null>("a"))).not.toThrow()
      expect(coalesce(column("x")).node).toEqual({
        type: "function_call",
        name: "COALESCE",
        args: [{ type: "column_ref", column: "x" }],
      })
    })
  })

  describe("concat", () => {
    it("rejects zero args", () => {
      expect(() => untyped.concat!()).toThrow(InvalidExpressionError)
    })
    it("accepts one arg", () => {
      expect(() => concat(val("a"))).not.toThrow()
    })
  })

  describe("greatest / least", () => {
    it("reject zero and one arg", () => {
      expect(() => untyped.greatest!()).toThrow(InvalidExpressionError)
      expect(() => untyped.greatest!(val(1))).toThrow(/at least two/)
      expect(() => untyped.least!()).toThrow(InvalidExpressionError)
      expect(() => untyped.least!(val(1))).toThrow(/at least two/)
    })
    it("accept two or more args", () => {
      expect(() => greatest(val(1), val(2))).not.toThrow()
      expect(() => least(val(1), val(2), val(3))).not.toThrow()
    })
  })

  describe("jsonBuildObject", () => {
    it("rejects zero pairs", () => {
      expect(() => jsonBuildObject({})).toThrow(InvalidExpressionError)
      expect(() => jsonBuildObject({})).toThrow(/at least one/)
    })
    it("accepts one pair", () => {
      expect(() => jsonBuildObject({ k: val("v") })).not.toThrow()
    })
  })

  describe("tuple", () => {
    it("rejects zero args (empty `()` is a syntax error everywhere)", () => {
      expect(() => tuple()).toThrow(InvalidExpressionError)
    })
    it("allows single-element tuple (prints as parenthesized expression)", () => {
      expect(() => tuple(val(1))).not.toThrow()
    })
  })

  describe("error shape", () => {
    it("reports the function name and the actual arg count", () => {
      let error: unknown
      try {
        untyped.greatest!(val(1))
      } catch (err) {
        error = err
      }
      expect(error).toBeInstanceOf(InvalidExpressionError)
      expect((error as Error).message).toMatch(/greatest\(\)/)
      expect((error as Error).message).toMatch(/got 1/)
    })
  })
})
