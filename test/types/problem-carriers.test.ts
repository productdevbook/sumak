import { readFileSync, readdirSync } from "node:fs"

import { describe, expect, expectTypeOf, it } from "vitest"

import type { Problem } from "../../src/index.ts"

const files = readdirSync("src", { recursive: true, encoding: "utf8" })
  .map((file) => file.replaceAll("\\", "/"))
  .filter((file) => file.endsWith(".ts") && file !== "problem.ts")

/** An object type whose key is a message and whose value is `never`. */
const CARRIERS = [
  /readonly\s+["'`][^"'`\n]*["'`]\s*:\s*never\b/,
  /\bin\s+["'`][^\]]*\]\s*:\s*never\b/,
]

describe("Problem is the one type that carries a message", () => {
  it("has the message as its only key, and no value", () => {
    expectTypeOf<keyof Problem<"a() needs b">>().toEqualTypeOf<"a() needs b">()
    expectTypeOf<Problem<"a() needs b">["a() needs b"]>().toEqualTypeOf<never>()
  })

  it.each([
    'type Refused = { readonly "doUpdate() needs a target": never }',
    "type Refused = { readonly [M in `${What} is not available`]: never }",
  ])("finds %s", (source) => {
    expect(CARRIERS.some((carrier) => carrier.test(source))).toBe(true)
  })

  it("no other file of src/ builds one", () => {
    const found = files.filter((file) => {
      const text = readFileSync(`src/${file}`, "utf8")
      return CARRIERS.some((carrier) => carrier.test(text))
    })
    expect(found).toEqual([])
  })
})
