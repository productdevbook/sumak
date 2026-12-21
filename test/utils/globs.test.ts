import { describe, expect, it } from "vitest"

import { InvalidConfigError } from "../../src/errors.ts"
import { compileGlobs } from "../../src/utils/globs.ts"

const matching = (patterns: string[], names: string[]): string[] => {
  const match = compileGlobs(patterns, "exclude")
  return names.filter((name) => match(name) !== undefined)
}

describe("compileGlobs", () => {
  it("reads * as any run of characters and the rest as written", () => {
    expect(matching(["a*z"], ["az", "a.b.z", "a\nz", "za", "azz1"])).toEqual([
      "az",
      "a.b.z",
      "a\nz",
    ])
    expect(matching(["a.b"], ["a.b", "axb"])).toEqual(["a.b"])
    expect(matching(["a?[b]"], ["a?[b]", "axb"])).toEqual(["a?[b]"])
    expect(matching(["Users"], ["users", "Users"])).toEqual(["Users"])
  })

  it("lets the last match win", () => {
    const names = ["other_svc_users", "other_svc_shared", "orders"]
    expect(matching(["other_svc_*", "!other_svc_shared"], names)).toEqual(["other_svc_users"])
    expect(matching(["!other_svc_shared", "other_svc_*"], names)).toEqual([
      "other_svc_users",
      "other_svc_shared",
    ])
    expect(matching(["*", "!other_svc_*", "other_svc_users"], names)).toEqual([
      "other_svc_users",
      "orders",
    ])
  })

  it("answers with the pattern that matched", () => {
    expect(compileGlobs(["a*", "ab*"], "exclude")("abc")).toBe("ab*")
    expect(compileGlobs([], "exclude")("abc")).toBeUndefined()
  })

  it.each([[""], ["!"], [5]])("refuses the pattern %j and names the option", (pattern) => {
    expect(() => compileGlobs([pattern as string], "include")).toThrow(InvalidConfigError)
    expect(() => compileGlobs([pattern as string], "include")).toThrow(
      "include: a pattern is a non-empty string",
    )
  })

  it("refuses a value that is not a list", () => {
    expect(() => compileGlobs("a*" as unknown as string[], "exclude")).toThrow(
      "exclude: takes a list of patterns",
    )
  })
})
