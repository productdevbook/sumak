import { describe, expect, it } from "vitest"

import { jsonPathLiteral } from "../../src/utils/json-path.ts"

describe("jsonPathLiteral", () => {
  it("quotes an object key as a JSONPath member", () => {
    expect(jsonPathLiteral("first name", "mysql")).toBe(`'$."first name"'`)
    expect(jsonPathLiteral("first name", "sqlite")).toBe(`'$."first name"'`)
  })

  it("addresses one key for * and a dotted name", () => {
    expect(jsonPathLiteral("*", "sqlite")).toBe(`'$."*"'`)
    expect(jsonPathLiteral("a.b", "sqlite")).toBe(`'$."a.b"'`)
    expect(jsonPathLiteral("*", "mysql")).toBe(`'$."*"'`)
    expect(jsonPathLiteral("a.b", "mysql")).toBe(`'$."a.b"'`)
  })

  it("keeps an all-digit step as an array index", () => {
    expect(jsonPathLiteral("0", "sqlite")).toBe("'$[0]'")
    expect(jsonPathLiteral("12", "mysql")).toBe("'$[12]'")
  })

  it("escapes a quote and a backslash inside the key, then the SQL literal", () => {
    expect(jsonPathLiteral('q"x', "sqlite")).toBe(`'$."q\\u0022x"'`)
    expect(jsonPathLiteral("a\\b", "sqlite")).toBe(`'$."a\\\\b"'`)
    expect(jsonPathLiteral('q"x', "mysql")).toBe(`'$."q\\\\"x"'`)
    expect(jsonPathLiteral("it's", "sqlite")).toBe(`'$."it''s"'`)
  })
})
