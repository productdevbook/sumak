import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import { DRIVERS, driverTable } from "../../scripts/driver-table.ts"

const manifest = JSON.parse(readFileSync("package.json", "utf8")) as {
  exports: Record<string, unknown>
  dependencies?: Record<string, string>
  peerDependencies: Record<string, string>
  peerDependenciesMeta: Record<string, { optional?: boolean }>
}
const peers = Object.keys(manifest.peerDependencies)

describe("the clients in package.json", () => {
  it("are peers, each optional, and nothing is a dependency", () => {
    expect(Object.keys(manifest.dependencies ?? {})).toEqual([])
    expect(manifest.peerDependenciesMeta).toEqual(
      Object.fromEntries(peers.map((name) => [name, { optional: true }])),
    )
  })

  it("are the packages the drivers take", () => {
    expect([...new Set(DRIVERS.flatMap((row) => row.packages))].sort()).toEqual([...peers].sort())
  })

  it("have a range closed at both ends", () => {
    for (const [name, range] of Object.entries(manifest.peerDependencies)) {
      expect(range, name).toMatch(/^(?:\^\d+\.\d+\.\d+|>=\d+(?:\.\d+){0,2} <\d+(?:\.\d+){0,2})$/)
    }
  })
})

describe("the driver table", () => {
  it("has one row for each driver sumak exports", () => {
    const entries = Object.keys(manifest.exports)
      .filter((key) => key.startsWith("./drivers/"))
      .map((key) => key.slice("./drivers/".length))
    expect(DRIVERS.map((row) => row.entry).sort()).toEqual(entries.sort())
  })

  it.each(DRIVERS)("$entry exports $factory", async ({ entry, factory, packages, runtime }) => {
    const driver = (await import(`../../src/drivers/${entry}.ts`)) as Record<string, unknown>
    expect(driver[factory]).toBeTypeOf("function")
    expect(packages.length > 0).toBe(runtime === undefined)
  })

  it("in the README is the output of scripts/driver-table.ts", () => {
    const readme = readFileSync("README.md", "utf8")
    const [start, end] = ["<!-- driver-table:start -->", "<!-- driver-table:end -->"]
    expect(readme).toContain(start)
    expect(readme).toContain(end)
    const table = readme.slice(readme.indexOf(start) + start.length, readme.indexOf(end)).trim()
    expect(table).toBe(driverTable(manifest.peerDependencies))
  })
})
