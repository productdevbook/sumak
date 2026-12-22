import { describe, expect, it } from "vitest"

import { cutSql, echo, quote } from "../../src/utils/quote.ts"

describe("quote", () => {
  it("quotes and escapes a string", () => {
    expect(quote("users")).toBe('"users"')
    expect(quote('a"b\nc\\')).toBe('"a\\"b\\nc\\\\"')
    expect(quote("a\u0000\u001B[31m")).toBe('"a\\u0000\\u001b[31m"')
    expect(quote("a\u007F\u0085\u2028\u2029")).toBe('"a\\u007f\\u0085\\u2028\\u2029"')
  })

  it("cuts at 80 characters of the input", () => {
    expect(quote("x".repeat(80))).toBe(`"${"x".repeat(80)}"`)
    expect(quote("x".repeat(81))).toBe(`"${"x".repeat(80)}…"`)
    expect(quote("\n".repeat(200))).toBe(`"${"\\n".repeat(80)}…"`)
  })
})

describe("echo", () => {
  it("quotes only a string and never prints what an object holds", () => {
    expect(echo("5")).toBe('"5"')
    expect(echo(5)).toBe("5")
    expect(echo(Number.NaN)).toBe("NaN")
    expect(echo(undefined)).toBe("undefined")
    expect(echo(null)).toBe("null")
    expect(echo({ password: "secret" })).toBe("an object")
    expect(echo(["secret"])).toBe("an array")
    expect(echo(() => "secret")).toBe("a function")
  })
})

describe("cutSql", () => {
  it("cuts at 200 characters", () => {
    expect(cutSql("s".repeat(200))).toBe("s".repeat(200))
    expect(cutSql("s".repeat(201))).toBe(`${"s".repeat(200)}…`)
  })
})
