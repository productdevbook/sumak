import { describe, expect, expectTypeOf, it } from "vitest"

import type { Expression } from "../../src/query/expression.ts"
import { upper } from "../../src/query/functions.ts"
import { sql } from "../../src/query/sql.ts"

describe("sql.lit keeps the literal's type", () => {
  it("types the expression by its value", () => {
    expectTypeOf(sql.lit("a")).toEqualTypeOf<Expression<"a">>()
    expectTypeOf(sql.lit(7)).toEqualTypeOf<Expression<7>>()
    expectTypeOf(sql.lit(null)).toEqualTypeOf<Expression<null>>()
  })

  it("is accepted where a function wants a string", () => {
    expect(upper(sql.lit("a")).node).toMatchObject({ type: "function_call" })
  })
})
