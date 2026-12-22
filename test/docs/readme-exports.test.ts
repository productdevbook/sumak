import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

import { describe, expect, it } from "vitest"

import { documentation } from "./pages.ts"

const root = resolve(".")
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
  exports: Record<string, { default: string }>
}

function sourceFor(specifier: string): string {
  const key = specifier === "sumak" ? "." : "./" + specifier.slice("sumak/".length)
  const entry = pkg.exports[key]
  if (!entry)
    throw new Error(`the documentation imports "${specifier}" which package.json does not export`)
  const base = entry.default.replace(/^\.\/dist\//, "src/").replace(/\.mjs$/, "")
  const file = resolve(root, base + ".ts")
  if (!readdirSync(resolve(file, "..")).includes(file.split("/").pop()!)) {
    throw new Error(`${specifier} maps to missing ${file}`)
  }
  return file
}

function typeNames(file: string): Set<string> {
  const text = readFileSync(file, "utf8")
  const names = new Set<string>()
  for (const m of text.matchAll(/export\s+type\s*\{([^}]*)\}/g)) {
    for (const part of m[1]!.split(",")) {
      const name = part
        .trim()
        .split(/\s+as\s+/)
        .pop()!
        .trim()
      if (name) names.add(name)
    }
  }
  for (const m of text.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of m[1]!.split(",")) {
      const t = part.trim()
      if (t.startsWith("type "))
        names.add(
          t
            .slice(5)
            .split(/\s+as\s+/)
            .pop()!
            .trim(),
        )
    }
  }
  for (const m of text.matchAll(/export\s+(?:type|interface)\s+(\w+)/g)) names.add(m[1]!)
  return names
}

const moduleCache = new Map<string, Set<string>>()
async function exportedNames(specifier: string): Promise<Set<string>> {
  const cached = moduleCache.get(specifier)
  if (cached) return cached
  const file = sourceFor(specifier)
  const names = typeNames(file)
  const mod = (await import(file)) as Record<string, unknown>
  for (const key of Object.keys(mod)) names.add(key)
  moduleCache.set(specifier, names)
  return names
}

interface Block {
  page: string
  line: number
  code: string
}

function tsBlocks(): Block[] {
  const blocks: Block[] = []
  const re = /^```ts[^\n]*\n([\s\S]*?)^```/gm
  for (const [page, text] of documentation()) {
    if (page === "MIGRATION.md") continue
    for (const m of text.matchAll(re)) {
      const line = text.slice(0, m.index).split("\n").length + 1
      blocks.push({ page, line, code: m[1]! })
    }
  }
  return blocks
}

interface ImportEntry {
  line: number
  specifier: string
  names: string[]
}

function importsOf(block: Block): ImportEntry[] {
  const out: ImportEntry[] = []
  for (const m of block.code.matchAll(
    /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*"(sumak[^"]*)"/g,
  )) {
    const names = m[1]!
      .split(",")
      .map((n) => n.trim().replace(/^type\s+/, ""))
      .filter(Boolean)
      .map((n) => n.split(/\s+as\s+/)[0]!.trim())
    const line = block.line + block.code.slice(0, m.index).split("\n").length - 1
    out.push({ line, specifier: m[2]!, names })
  }
  return out
}

const keywords = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "function",
  "return",
  "await",
  "async",
  "new",
  "typeof",
  "import",
  "super",
  "require",
  "describe",
  "it",
  "expect",
])
const globals = new Set([
  "Promise",
  "Object",
  "Array",
  "String",
  "Number",
  "Boolean",
  "Date",
  "Error",
  "Symbol",
  "JSON",
  "Math",
  "Map",
  "Set",
  "BigInt",
  "console",
  "fetch",
  "setTimeout",
  "parseInt",
  "parseFloat",
  "Buffer",
  "URL",
  "Record",
  "Partial",
  "Pick",
  "Omit",
])

function stripped(block: Block): string {
  return block.code
    .replace(/\/\/.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '""')
}

function declaredIn(block: Block): Set<string> {
  const code = stripped(block)
  const declared = new Set<string>()
  for (const m of code.matchAll(/\b(?:const|let|var|function|class)\s+(\w+)/g)) declared.add(m[1]!)
  for (const m of code.matchAll(/\b(?:const|let|var)\s*[{[]([^}\]]*)[}\]]/g)) {
    for (const p of m[1]!.split(",")) declared.add(p.split(":").pop()!.split("=")[0]!.trim())
  }
  for (const m of code.matchAll(/\(([^()]*)\)\s*=>|\b(\w+)\s*=>/g)) {
    for (const p of (m[1] ?? m[2] ?? "").split(",")) declared.add(p.split(/[:=]/)[0]!.trim())
  }
  for (const m of code.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s*from/g)) {
    for (const p of m[1]!.split(",")) declared.add(/(\w+)\s*$/.exec(p)?.[1] ?? "")
  }
  for (const m of code.matchAll(/import\s+(\w+)\s+from/g)) declared.add(m[1]!)
  return declared
}

function calledNames(block: Block): string[] {
  const code = stripped(block)
  const names = new Set<string>()
  for (const m of code.matchAll(/(?<![\w.$])([A-Za-z_]\w*)\s*(?:<[^<>()]*>)?\(/g)) {
    const before = code.slice(Math.max(0, m.index! - 12), m.index!)
    if (/(?:function|class|new|get|set)\s+$/.test(before)) continue
    names.add(m[1]!)
  }
  return [...names]
}

const userCode = new Set(["query", "execute", "getCurrentTenantId", "writeFileSync"])

describe("the ts blocks of README and docs/", () => {
  const blocks = tsBlocks()

  it("finds the ts blocks", () => {
    expect(blocks.length).toBeGreaterThan(200)
  })

  it("every named import from a sumak entry is exported by that entry", async () => {
    const problems: string[] = []
    for (const block of blocks) {
      for (const imp of importsOf(block)) {
        let names: Set<string>
        try {
          names = await exportedNames(imp.specifier)
        } catch (error) {
          problems.push(`${block.page}:${imp.line} ${(error as Error).message}`)
          continue
        }
        for (const name of imp.names) {
          if (!names.has(name))
            problems.push(`${block.page}:${imp.line} ${imp.specifier} has no export "${name}"`)
        }
      }
    }
    expect(problems).toEqual([])
  })

  it("no block calls a helper that is neither exported nor declared anywhere in the documentation", async () => {
    const known = new Set([...keywords, ...globals, ...userCode])
    for (const key of Object.keys(pkg.exports)) {
      const specifier = key === "." ? "sumak" : "sumak/" + key.slice(2)
      for (const n of await exportedNames(specifier)) known.add(n)
    }
    for (const block of blocks) for (const n of declaredIn(block)) known.add(n)
    const problems: string[] = []
    for (const block of blocks) {
      for (const name of calledNames(block)) {
        if (!known.has(name))
          problems.push(
            `${block.page}:${block.line} calls ${name}() which is not defined or exported`,
          )
      }
    }
    expect(problems).toEqual([])
  })
})
