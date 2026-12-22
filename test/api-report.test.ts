import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
  exports: Record<string, { default: string }>
  sideEffects: string[]
}

const ENTRIES = Object.keys(pkg.exports)
/** Entries that are imported for what they do and export nothing. */
const SIDE_EFFECT_ENTRIES = ["./sql/register"]

const reportOf = (key: string) =>
  readFileSync(join("api", `${key === "." ? "sumak" : key.slice(2)}.api.md`), "utf8")

interface Section {
  readonly name: string
  readonly stability: string | undefined
  readonly site: string | undefined
}

function sections(report: string): Section[] {
  return report
    .split(/^## /m)
    .slice(1)
    .map((block) => ({
      name: block.slice(0, block.indexOf("\n")),
      stability: /^- stability: (\S+)$/m.exec(block)?.[1],
      site: /^- declared in: (\S+)$/m.exec(block)?.[1],
    }))
}

describe("the API report", () => {
  it.each(ENTRIES.filter((key) => !SIDE_EFFECT_ENTRIES.includes(key)))(
    "%s has a report that lists its exports",
    (key) => {
      const list = sections(reportOf(key))
      expect(list.length).toBeGreaterThan(0)
      expect(list.map((s) => s.name)).toEqual(list.map((s) => s.name).toSorted())
    },
  )

  it.each(SIDE_EFFECT_ENTRIES)("%s has a side effect and exports nothing", (key) => {
    expect(pkg.sideEffects).toContain(pkg.exports[key]!.default)
    expect(sections(reportOf(key))).toEqual([])
  })

  it.each(ENTRIES)("%s marks every export stable or experimental", (key) => {
    for (const section of sections(reportOf(key))) {
      expect(["stable", "experimental"], section.name).toContain(section.stability)
      expect(section.site, section.name).toMatch(/^dist\/.+\.d\.mts$/)
    }
  })

  it("marks an export experimental only through its @experimental tag", () => {
    const otel = sections(reportOf("./otel"))
    expect(otel.every((s) => s.stability === "experimental")).toBe(true)
    const core = new Map(sections(reportOf(".")).map((s) => [s.name, s.stability]))
    expect(core.get("SelectNode")).toBe("experimental")
    expect(core.get("sumak")).toBe("stable")
  })
})
