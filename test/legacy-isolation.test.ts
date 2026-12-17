import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

import { describe, expect, it } from "vitest"

const root = resolve(".")
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
  exports: Record<string, { default: string }>
}

const IMPORT = /(?:from|import)\s*\(?\s*"(\.[^"]+)"/g

function readable(file: string): boolean {
  try {
    readFileSync(file, "utf8")
    return true
  } catch {
    return false
  }
}

function listTs(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = resolve(dir, name)
    if (name.endsWith(".ts")) return [path]
    try {
      return listTs(path)
    } catch {
      return []
    }
  })
}

function reachable(entry: string): Set<string> {
  const seen = new Set<string>()
  const queue = [entry]
  while (queue.length > 0) {
    const file = queue.pop()!
    if (seen.has(file)) continue
    seen.add(file)
    for (const m of readFileSync(file, "utf8").matchAll(IMPORT)) {
      const target = resolve(file, "..", m[1]!)
      if (readable(target)) queue.push(target)
    }
  }
  return seen
}

const entries = Object.entries(pkg.exports).map(([name, target]) => ({
  name,
  file: resolve(root, target.default.replace(/^\.\/dist\//, "src/").replace(/\.mjs$/, ".ts")),
}))

describe("src/legacy", () => {
  it("is not reachable from any public entry", () => {
    expect(entries.length).toBeGreaterThan(8)
    for (const { name, file } of entries) {
      const legacy = [...reachable(file)].filter((f) => f.startsWith(resolve(root, "src/legacy")))
      expect(legacy, `entry "${name}" reaches the legacy code`).toEqual([])
    }
  })

  it("is not imported by anything else under src/", () => {
    const sources = listTs(resolve(root, "src")).filter(
      (f) => !f.startsWith(resolve(root, "src/legacy")),
    )
    const importers = sources.filter((f) => /from\s+"[^"]*\/legacy\//.test(readFileSync(f, "utf8")))
    expect(importers).toEqual([])
  })

  it("is the only thing test/legacy.ts reaches the old class through", () => {
    const text = readFileSync(resolve(root, "test/legacy.ts"), "utf8")
    expect(text).toContain('"../src/legacy/sumak.ts"')
  })
})
