import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import * as core from "../src/index.ts"
import * as schemaEntry from "../src/schema.ts"

const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
  exports: Record<string, unknown>
}

const ENTRIES = [
  ".",
  "./pg",
  "./mssql",
  "./mysql",
  "./sqlite",
  "./schema",
  "./ddl",
  "./migrate",
  "./introspect",
  "./otel",
  "./cli",
  "./drivers/pg",
  "./drivers/mysql2",
  "./drivers/better-sqlite3",
  "./drivers/mssql",
]

interface Export {
  readonly entry: string
  readonly name: string
  readonly declaration: string
}

const reportName = (key: string) => (key === "." ? "sumak" : key.slice(2))

function exportsOf(key: string): Export[] {
  const report = readFileSync(join("api", `${reportName(key)}.api.md`), "utf8")
  return report
    .split(/^## /m)
    .slice(1)
    .map((block) => {
      const name = block.slice(0, block.indexOf("\n"))
      const site = /^- declared in: (\S+)$/m.exec(block)![1]!
      const declaredAs = /^- declared as: (\S+)$/m.exec(block)?.[1] ?? name
      return { entry: key, name, declaration: `${site}#${declaredAs}` }
    })
}

const namesOf = (key: string) => new Set(exportsOf(key).map((e) => e.name))

describe("package.json exports", () => {
  it("lists exactly the entries", () => {
    expect(Object.keys(pkg.exports)).toEqual(ENTRIES)
  })
})

describe("one name, one declaration", () => {
  const all = ENTRIES.flatMap(exportsOf)

  it("no name resolves to two declarations across entries", () => {
    const byName = new Map<string, Map<string, string[]>>()
    for (const e of all) {
      const sites = byName.get(e.name) ?? new Map<string, string[]>()
      sites.set(e.declaration, [...(sites.get(e.declaration) ?? []), e.entry])
      byName.set(e.name, sites)
    }
    const clashes = [...byName]
      .filter(([, sites]) => sites.size > 1)
      .map(
        ([name, sites]) =>
          `${name}: ${[...sites].map(([d, es]) => `${d} in ${es.join(", ")}`).join(" | ")}`,
      )
    expect(clashes).toEqual([])
  })

  it("a name exported by two dialect entries is one binding", () => {
    const dialects = ["./pg", "./mysql", "./sqlite", "./mssql"].flatMap(exportsOf)
    const shared = dialects.filter((e) => dialects.filter((o) => o.name === e.name).length > 1)
    expect(shared.length).toBeGreaterThan(0)
    for (const e of shared) {
      const same = dialects.filter((o) => o.name === e.name)
      expect(new Set(same.map((o) => o.declaration)), e.name).toHaveProperty("size", 1)
    }
  })

  it("sumak/schema re-exports the bindings of sumak", () => {
    const coreNames = namesOf(".")
    for (const name of namesOf("./schema")) expect(coreNames.has(name), name).toBe(true)
    for (const [name, value] of Object.entries(schemaEntry)) {
      expect((core as Record<string, unknown>)[name], name).toBe(value)
    }
  })
})

describe("names that moved", () => {
  it.each([
    "ColumnBuilder",
    "CheckDef",
    "ExcludeDef",
    "ExcludeElementDef",
    "ForeignKeyDef",
    "IndexColumn",
    "IndexDef",
    "PrimaryKeyDef",
    "TableConstraints",
    "TableOptions",
    "UniqueDef",
    "FunctionNames",
    "TableNames",
    "ViewNames",
  ])("%s is exported from sumak", (name) => {
    expect(namesOf(".").has(name)).toBe(true)
  })

  it("DDLNode is exported from sumak/ddl only", () => {
    expect(namesOf("./ddl").has("DDLNode")).toBe(true)
    expect(namesOf(".").has("DDLNode")).toBe(false)
  })

  it("the CLI's config type is CliConfig, and sumak keeps SumakConfig", () => {
    expect(namesOf("./cli").has("CliConfig")).toBe(true)
    expect(namesOf("./cli").has("SumakConfig")).toBe(false)
    expect(namesOf(".").has("SumakConfig")).toBe(true)
  })

  it("the column factories are values of sumak", () => {
    for (const name of ["integer", "text", "serial", "varchar", "uuid", "jsonb"] as const) {
      expect(typeof core[name], name).toBe("function")
    }
  })
})
