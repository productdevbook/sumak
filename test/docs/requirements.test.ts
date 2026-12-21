import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import { ENGINE_NAMES, MINIMUM_VERSIONS } from "../../src/dialect/version.ts"
import type { Engine } from "../../src/dialect/version.ts"

const readme = readFileSync("README.md", "utf8")
const section = /^#+ Requirements\n([\s\S]*?)(?=^#+ |(?![\s\S]))/m.exec(readme)?.[1]
const rows = new Map(
  (section ?? "")
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .map((line) => line.split("|").map((cell) => cell.trim()))
    .map((cells) => [cells[1]!, cells[2]!] as const),
)

describe.skipIf(section === undefined)("the Requirements table of README", () => {
  it("names the Node version of package.json engines", () => {
    const { engines } = JSON.parse(readFileSync("package.json", "utf8")) as {
      engines: { node: string }
    }
    expect(`>=${rows.get("Node")}`).toBe(engines.node)
  })

  it("names the oldest tested Bun, Deno and TypeScript", () => {
    expect([rows.get("Bun"), rows.get("Deno"), rows.get("TypeScript")]).toEqual([
      "1.3.0",
      "2.0.0",
      "5.9",
    ])
  })

  it("names the minimum of each database", () => {
    for (const engine of Object.keys(MINIMUM_VERSIONS) as Engine[]) {
      expect(rows.get(ENGINE_NAMES[engine]), engine).toBe(MINIMUM_VERSIONS[engine].raw)
    }
  })

  it("has the Workers sentence", () => {
    expect(section).toContain("Cloudflare Workers: supported, no compatibility flag")
  })
})
