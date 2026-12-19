import { execFileSync } from "node:child_process"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"

import { beforeAll, describe, expect, it } from "vitest"

const dist = "dist"

function walk(dir: string, accept: (name: string) => boolean): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return walk(path, accept)
    return accept(name) ? [path] : []
  })
}

const declarations = (dir: string) => walk(dir, (name) => name.endsWith(".d.mts"))
const sources = (dir: string) =>
  walk(dir, (name) => name.endsWith(".ts") && !name.endsWith(".d.ts"))

function exists(path: string): boolean {
  try {
    readFileSync(path, "utf8")
    return true
  } catch {
    return false
  }
}

beforeAll(() => {
  if (!exists(join(dist, "index.d.mts"))) {
    execFileSync(join("node_modules", ".bin", "tsdown"), [])
  }
}, 180_000)

describe("@internal", () => {
  it("is in no declaration file of dist", () => {
    const offenders = declarations(dist).filter((file) =>
      readFileSync(file, "utf8").includes("@internal"),
    )
    expect(offenders).toEqual([])
  })

  it("exported symbols tagged @internal are not declared in dist", () => {
    const tagged =
      /\/\*\*(?:(?!\*\/)[\s\S])*@internal(?:(?!\*\/)[\s\S])*\*\/\s*export (?:declare )?(?:abstract )?(?:async )?(?:function|class|const|interface|type|enum) (\w+)/g
    const found: string[] = []
    for (const file of sources("src")) {
      const text = readFileSync(file, "utf8")
      const declared = join(dist, file.slice("src/".length).replace(/\.ts$/, ".d.mts"))
      if (!exists(declared)) continue
      const output = readFileSync(declared, "utf8")
      for (const match of text.matchAll(tagged)) {
        const name = match[1]!
        if (
          new RegExp(
            `(?:declare|export) (?:abstract )?(?:function|class|const|interface|type|enum) ${name}\\b`,
          ).test(output)
        ) {
          found.push(`${file}: ${name}`)
        }
      }
    }
    expect(found).toEqual([])
  })

  it("covers the printers, the AST helpers and the plugin classes", () => {
    const read = (file: string) => readFileSync(file, "utf8")
    expect(read("src/printer/pg.ts")).toContain("@internal")
    expect(read("src/ast/expression.ts")).toContain("@internal")
    expect(read("src/plugin/plugin-manager.ts")).toContain("@internal")
    expect(read(join(dist, "printer", "pg.d.mts"))).not.toContain("PgPrinter")
    expect(read(join(dist, "ast", "expression.d.mts"))).not.toContain("function binOp")
    expect(read(join(dist, "plugin", "plugin-manager.d.mts"))).not.toContain("PluginManager")
  })
})

describe("AST types in the entries", () => {
  const AST_TYPES_LISTED_AS_STABLE = new Set(["CopyOptions"])

  it("no AST type is stable unless the entry design lists it", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
      exports: Record<string, unknown>
    }
    const stable: string[] = []
    for (const key of Object.keys(pkg.exports)) {
      const report = readFileSync(
        join("api", `${key === "." ? "sumak" : key.slice(2)}.api.md`),
        "utf8",
      )
      for (const block of report.split(/^## /m).slice(1)) {
        const name = block.slice(0, block.indexOf("\n"))
        const site = /^- declared in: (\S+)$/m.exec(block)![1]!
        const stability = /^- stability: (\S+)$/m.exec(block)![1]
        if (site.startsWith("dist/ast/") && stability === "stable") stable.push(`${key} ${name}`)
      }
    }
    expect(stable.filter((s) => !AST_TYPES_LISTED_AS_STABLE.has(s.split(" ")[1]!))).toEqual([])
  })
})
