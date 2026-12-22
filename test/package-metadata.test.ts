import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

import { describe, expect, it } from "vitest"

const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
  sideEffects?: unknown
  dependencies?: unknown
  version: string
  engines: { node: string }
  exports: Record<string, { types: string; default: string }>
  peerDependencies: Record<string, string>
  peerDependenciesMeta: Record<string, { optional: boolean }>
  typescript: { contentMapper: Record<string, unknown> }
}

describe("package.json", () => {
  it("declares the library free of import side effects, but for the preload", () => {
    expect(pkg.sideEffects).toEqual([pkg.exports["./sql/register"]!.default])
  })

  it("has no runtime dependencies", () => {
    expect(pkg.dependencies).toBeUndefined()
  })

  it("is the content mapper of .sql files, and says nothing about their output", () => {
    expect(pkg.typescript.contentMapper).toEqual({
      exec: ["node", "dist/sql/mapper.mjs"],
      extensions: [".sql"],
      dynamicConfig: true,
    })
    expect(() => readFileSync(resolve("src/sql/mapper.ts"), "utf8")).not.toThrow()
  })

  it("asks for PGlite and the clients of its drivers, and only as an option", () => {
    const peers = [
      "@aws-sdk/client-rds-data",
      "@electric-sql/pglite",
      "@libsql/client",
      "@neondatabase/serverless",
      "better-sqlite3",
      "mssql",
      "mysql2",
      "pg",
      "pg-copy-streams",
      "pg-cursor",
      "postgres",
    ]
    expect(Object.keys(pkg.peerDependencies)).toEqual(peers)
    expect(pkg.peerDependenciesMeta).toEqual(
      Object.fromEntries(peers.map((name) => [name, { optional: true }])),
    )
  })

  it("declares the oldest Node version of its release line", () => {
    const before1 = pkg.version.startsWith("0.")
    expect(pkg.engines.node).toBe(before1 ? ">=22.12" : ">=24")
  })

  it("imports no validation library in src: zod and valibot are for the tests", () => {
    const files = readdirSync("src", { recursive: true, encoding: "utf8" })
    const importing = files
      .filter((f) => f.endsWith(".ts"))
      .filter((f) =>
        /^(?:import|export|\}).*from "(?:zod|valibot)/m.test(
          readFileSync(resolve("src", f), "utf8"),
        ),
      )
    expect(importing).toEqual([])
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
      "./validate",
      "./sql",
      "./sql/plugin",
      "./sql/register",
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
