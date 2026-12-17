import { readFileSync } from "node:fs"
import { resolve } from "node:path"

import { describe, expect, it } from "vitest"

const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
  sideEffects?: unknown
  dependencies?: unknown
  exports: Record<string, { types: string; default: string }>
}

describe("package.json", () => {
  it("declares the library free of import side effects", () => {
    expect(pkg.sideEffects).toBe(false)
  })

  it("has no runtime dependencies", () => {
    expect(pkg.dependencies).toBeUndefined()
  })

  it("exports the sub-paths that keep the heavy parts out of the main entry", () => {
    for (const key of [
      "./pg",
      "./mysql",
      "./sqlite",
      "./mssql",
      "./schema",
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
  const entry = readFileSync("src/index.ts", "utf8")
  const typeNames = [...entry.matchAll(/export\s+type\s*\{([^}]*)\}/g)].flatMap((m) =>
    m[1]!.split(",").filter((n) => n.trim() !== ""),
  )

  it("stays well under 200 names", async () => {
    const mod = (await import("../src/index.ts")) as Record<string, unknown>
    expect(Object.keys(mod).length + typeNames.length).toBeLessThan(200)
  })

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
