import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

describe("package.json", () => {
  it("declares the library free of import side effects", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { sideEffects?: unknown }
    expect(pkg.sideEffects).toBe(false)
  })
})
