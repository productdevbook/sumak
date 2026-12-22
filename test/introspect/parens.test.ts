import { describe, expect, it } from "vitest"

import { stripOuterParens } from "../../src/introspect/parens.ts"

describe("stripOuterParens", () => {
  it("takes off at most the given number of pairs", () => {
    expect(stripOuterParens("((price > 0))", 1)).toBe("(price > 0)")
    expect(stripOuterParens("((price > 0))", 2)).toBe("price > 0")
    expect(stripOuterParens(" ( price > 0 ) ", 2)).toBe("price > 0")
  })

  it("keeps parentheses that do not wrap the whole expression", () => {
    expect(stripOuterParens("(a > 0) AND (b > 0)", 2)).toBe("(a > 0) AND (b > 0)")
    expect(stripOuterParens("((a > 0) AND (b > 0))", 2)).toBe("(a > 0) AND (b > 0)")
    expect(stripOuterParens("lower(name)", 2)).toBe("lower(name)")
  })
})
