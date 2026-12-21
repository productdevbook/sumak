import { readFileSync } from "node:fs"
import { resolve } from "node:path"

import { describe, expect, it } from "vitest"

const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
  sideEffects?: unknown
  dependencies?: unknown
  version: string
  engines: { node: string }
  exports: Record<string, { types: string; default: string }>
}

describe("package.json", () => {
  it("declares the library free of import side effects", () => {
    expect(pkg.sideEffects).toBe(false)
  })

  it("has no runtime dependencies", () => {
    expect(pkg.dependencies).toBeUndefined()
  })

  it("declares the oldest Node version of its release line", () => {
    const before1 = pkg.version.startsWith("0.")
    expect(pkg.engines.node).toBe(before1 ? ">=22.12" : ">=24")
  })

  it("exports the sub-paths that keep the heavy parts out of the main entry", () => {
    for (const key of [
      "./pg",
      "./mysql",
      "./sqlite",
      "./mssql",
      "./ddl",
      "./migrate",
      "./introspect",
    ]) {
      expect(Object.keys(pkg.exports), key).toContain(key)
    }
  })

  it("maps every export to a source file", () => {
    for (const [key, entry] of Object.entries(pkg.exports)) {
      const source = entry.default.replace(/^\.\/dist\//, "src/").replace(/\.mjs$/, ".ts")
      expect(() => readFileSync(resolve(source), "utf8"), key).not.toThrow()
    }
  })
})

describe("the main entry", () => {
  it("does not carry the DDL builders, migrations or introspection", async () => {
    const mod = (await import("../src/index.ts")) as Record<string, unknown>
    for (const name of [
      "createFunction",
      "createTrigger",
      "diffSchemas",
      "applyMigration",
      "introspect",
    ]) {
      expect(mod[name], name).toBeUndefined()
    }
  })
})
