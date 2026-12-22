import { posix } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { importSpecifiers, unpackTarball } from "./tarball.ts"
import type { Unpacked } from "./tarball.ts"

/** These run beside a compiler, a bundler or a command line, never in an application's bundle. */
const TOOLS = new Set(["./cli", "./sql/plugin", "./sql/register"])

const RUNTIME_DRIVERS: Readonly<Record<string, readonly string[]>> = {}

let pkg: Unpacked

beforeAll(() => {
  pkg = unpackTarball()
}, 180_000)
afterAll(() => pkg.remove())

function outsideImports(entry: string): string[] {
  const seen = new Set<string>()
  const queue = [posix.normalize(entry)]
  const outside: string[] = []
  while (queue.length > 0) {
    const file = queue.pop()!
    if (seen.has(file)) continue
    seen.add(file)
    for (const specifier of importSpecifiers(pkg.read(file))) {
      if (specifier.startsWith(".")) queue.push(posix.join(posix.dirname(file), specifier))
      else outside.push(`${file}: ${specifier}`)
    }
  }
  return outside
}

describe("importSpecifiers", () => {
  it("reads statements and not comments", () => {
    expect(
      importSpecifiers(`import "a"
import { b } from "b"
import type { c } from "c";export * from "d"
// import "e"
/** import { f } from "node:f" */
const g = await import("g")
const text = \`x; import \${name} from "\${entry}"\``),
    ).toEqual(["a", "b", "c", "d", "g"])
  })
})

describe("what the built entries import", () => {
  it("the walk reaches node: from sumak/cli", () => {
    const entry = pkg.manifest.exports["./cli"]!
    expect(outsideImports(entry.default).some((found) => found.includes("node:"))).toBe(true)
  })

  it("no other entry than a tool reaches a node: or bare specifier", () => {
    const offenders = Object.entries(pkg.manifest.exports)
      .filter(([key]) => !TOOLS.has(key))
      .flatMap(([key, entry]) =>
        [...outsideImports(entry.default), ...outsideImports(entry.types)]
          .filter((found) => !RUNTIME_DRIVERS[key]?.includes(found.split(": ").pop()!))
          .map((found) => `${key} -> ${found}`),
      )
    expect(offenders).toEqual([])
  })
})
