import { describe, expect, it } from "vitest"

import {
  compare,
  failed,
  markdown,
  median,
  medianInterval,
  spread,
  winners,
} from "../../bench/src/report.ts"
import type { Report, Row } from "../../bench/src/report.ts"

const around = (center: number, rounds = 15) =>
  Array.from({ length: rounds }, (_, i) => center * (1 + (i - (rounds - 1) / 2) / 1000))

const row = (samples: Row["samples"], over: Partial<Row> = {}): Row => ({
  name: "select-all",
  group: "compile",
  unit: "ns",
  samples,
  ...over,
})

const report = (over: Partial<Report> = {}): Report => ({
  node: "v24.0.0",
  cpu: "a cpu",
  rounds: 15,
  startRounds: 12,
  warmMs: [250, 1000],
  versions: { base: "aaaaaaa", head: "bbbbbbb", kysely: "0.29.9", drizzle: "1.0.0" },
  rows: [],
  unsettled: [],
  sizes: [],
  profiles: [],
  failures: [],
  ...over,
})

const cells = (text: string, name: string) =>
  text
    .split("\n")
    .find((line) => line.startsWith(`| \`${name}\``))!
    .split(" | ")
    .map((cell) => cell.replaceAll("|", "").trim())

describe("the statistics", () => {
  it("the median and the spread do not follow one slow round", () => {
    expect(median([5, 1, 4, 2, 3])).toBe(3)
    expect(median([1, 2, 3, 4])).toBe(2.5)
    expect(median([1, 2, 3, 4, 1000])).toBe(3)
    expect(spread([1, 2, 3, 4, 5])).toBeCloseTo(1 / 3)
    expect(spread([7, 7, 7])).toBe(0)
  })

  it("the interval of the median comes from the ranks", () => {
    const values = (n: number) => Array.from({ length: n }, (_, i) => i + 1)
    expect(medianInterval(values(15))).toEqual([4, 12])
    expect(medianInterval(values(10))).toEqual([2, 9])
    expect(medianInterval(values(6))).toEqual([1, 6])
    expect(medianInterval(values(5))).toEqual([1, 5])
    expect(medianInterval([3])).toEqual([3, 3])
  })
})

describe("compare", () => {
  it("a steady difference is one", () => {
    const { ratio, noise } = compare(around(80), around(100))
    expect(ratio).toBeCloseTo(0.8)
    expect(noise).toBe(false)
  })

  it("a difference below the floor is noise, however steady", () => {
    expect(compare(around(98), around(100)).noise).toBe(true)
  })

  it("a difference that changes sides between the rounds is noise", () => {
    const first = Array.from({ length: 15 }, (_, i) => (i % 2 === 0 ? 120 : 80))
    const { ratio, noise } = compare(first, around(100))
    expect(ratio).toBeGreaterThan(1.1)
    expect(noise).toBe(true)
  })

  it("pairs the rounds: a slow machine that slows both changes nothing", () => {
    const load = Array.from({ length: 15 }, (_, i) => 1 + i)
    const { ratio, noise } = compare(
      load.map((factor) => 80 * factor),
      load.map((factor) => 100 * factor),
    )
    expect(ratio).toBeCloseTo(0.8)
    expect(noise).toBe(false)
  })

  it("refuses rounds that cannot be paired", () => {
    expect(() => compare([1, 2], [1])).toThrow("cannot pair 2 rounds with 1")
  })
})

describe("winners", () => {
  it("names the fastest library, and those within noise of it", () => {
    expect(winners(row({ head: around(80), kysely: around(100), drizzle: around(300) }))).toEqual([
      "head",
    ])
    expect(winners(row({ head: around(101), kysely: around(100), drizzle: around(300) }))).toEqual([
      "kysely",
      "head",
    ])
  })

  it("the base is no contender", () => {
    const base = around(10)
    expect(winners(row({ base, head: around(80), kysely: around(50) }))).toEqual(["kysely"])
    expect(winners(row({ base }))).toEqual([])
  })
})

describe("markdown", () => {
  it("has a line per scenario: the times, the ratios and the fastest", () => {
    const text = markdown(
      report({
        rows: [
          row({
            base: around(2000),
            head: around(1000),
            kysely: around(1250),
            drizzle: around(20_000),
          }),
        ],
      }),
    )
    expect(cells(text, "select-all")).toEqual([
      "`select-all`",
      "2,000 ±0 %",
      "1,000 ±0 %",
      "1,250 ±0 %",
      "20,000 ±0 %",
      "0.50×",
      "0.80×",
      "0.05×",
      "sumak",
    ])
    expect(text).toContain("Head against base: 1 faster, 0 slower, 0 within noise.")
    expect(text).toContain(
      "Fastest of 1 scenarios: sumak 1, kysely 0, drizzle 0; 0 are within noise.",
    )
  })

  it("says what is noise, and names what became slower", () => {
    const text = markdown(
      report({
        rows: [
          row({ base: around(100), head: around(101), kysely: around(100), drizzle: around(500) }),
          row(
            { base: around(100), head: around(150), kysely: around(100), drizzle: around(500) },
            { name: "select-where-eq" },
          ),
        ],
      }),
    )
    expect(cells(text, "select-all").slice(5)).toEqual([
      "≈ 1.01×",
      "≈ 1.01×",
      "0.20×",
      "kysely ≈ sumak",
    ])
    expect(text).toContain(
      "Head against base: 0 faster, 1 slower, 1 within noise. Slower: `select-where-eq` 1.50×.",
    )
    expect(text).toContain("≈ marks a difference within noise: below 3 %")
  })

  it("prints the note of a scenario and a dash for what was not measured", () => {
    const text = markdown(
      report({
        rows: [row({ head: around(80), kysely: around(100) }, { note: "drizzle has none" })],
      }),
    )
    expect(text).toContain("- `select-all`: drizzle has none")
    expect(cells(text, "select-all")).toEqual([
      "`select-all`",
      "—",
      "80.0 ±0 %",
      "100 ±0 %",
      "—",
      "—",
      "0.80×",
      "—",
      "sumak",
    ])
    expect(text).not.toContain("Head against base")
  })

  it("prints milliseconds for a cold start and kB for a size", () => {
    const text = markdown(
      report({
        rows: [
          row(
            { head: around(4.5), kysely: around(12.34), drizzle: around(30) },
            { name: "cold-pg", group: "cold", unit: "ms" },
          ),
        ],
        sizes: [{ dialect: "pg", gzip: { head: 12_345 }, minified: { head: 45_600 } }],
      }),
    )
    expect(cells(text, "cold-pg").slice(2, 5)).toEqual(["4.50 ±0 %", "12.3 ±0 %", "30.0 ±0 %"])
    expect(text).toContain("| `pg` | — | 12.3 (45.6) | — | — |")
  })

  it("says how the rounds and the warm-up were made", () => {
    const text = markdown(report())
    expect(text).toContain("15 rounds, 12 of first calls and cold starts")
    expect(text).toContain("warmed up for 250 ms or more")
    expect(text).not.toContain("Still getting faster")
  })

  it("names what was still getting faster in at least half of the rounds", () => {
    const text = markdown(
      report({
        rounds: 5,
        unsettled: [
          { contender: "head", name: "select-all", rounds: 5 },
          { contender: "head", name: "run-1", rounds: 3 },
          { contender: "kysely", name: "select-all", rounds: 2 },
          { contender: "drizzle", name: "run-100", rounds: 4 },
        ],
      }),
    )
    expect(text).toContain("- Still getting faster after 1000 ms of warm-up")
    expect(text).toContain("sumak `select-all`, `run-1`; drizzle `run-100`.")
  })

  it("has the first calls in a table of their own", () => {
    const text = markdown(
      report({
        rows: [
          row({ head: around(200), kysely: around(100) }, { name: "first-100-a", group: "first" }),
        ],
      }),
    )
    expect(text).toContain("### The first 100 calls")
    expect(cells(text, "first-100-a").at(-1)).toBe("kysely")
  })

  it("prints the functions of a profile: the name, the line and the two shares", () => {
    const compile = { name: "compile", at: "src/sumak.ts:7", self: 0.125, total: 0.9 }
    const gc = { name: "(garbage collector)", at: "", self: 0.25, total: 0.25 }
    const text = markdown(
      report({
        profiles: [
          {
            name: "run-1",
            calls: 12_345,
            samples: 9000,
            bySelf: [gc, compile],
            byTotal: [compile],
          },
        ],
      }),
    )
    expect(text).toContain("### Where sumak (head) spends its time")
    expect(text).toContain(
      "<details><summary><code>run-1</code>: 12,345 calls, 9,000 samples</summary>\n\n| most self time |",
    )
    expect(text).toContain("| `(garbage collector)` | — | 25.0 % | 25.0 % |")
    expect(text).toContain("| `compile` | `src/sumak.ts:7` | 12.5 % | 90.0 % |\n\n</details>")
    expect(markdown(report())).not.toContain("spends its time")
  })

  it("splits the cold start in its phases: the median, its share and the functions", () => {
    const load = { name: "(anonymous)", at: "src/errors.ts:1", self: 0.5, total: 0.75 }
    const phase = { samples: 1200, bySelf: [load], byTotal: [load] }
    const text = markdown(
      report({
        coldPhases: [
          { name: "reading", ms: { head: [6, 6, 60], kysely: [1] }, ...phase },
          { name: "the first query", ms: { head: [2, 2, 2], kysely: [3] }, ...phase },
        ],
      }),
    )
    expect(text).toContain("### Where a cold start goes")
    expect(text).toContain("| reading | — | 6.00 (75 %) | 1.00 (25 %) | — |")
    expect(text).toContain("| the first query | — | 2.00 (25 %) | 3.00 (75 %) | — |")
    expect(text).toContain("<details><summary>reading: 1,200 samples</summary>")
    expect(text).toContain("| `(anonymous)` | `src/errors.ts:1` | 50.0 % | 75.0 % |")
    expect(markdown(report())).not.toContain("Where a cold start goes")
  })

  it("lists what threw, on one line that cannot leave its code span", () => {
    const text = markdown(
      report({ failures: [{ contender: "base", name: "run-1", message: "no `many`\n  at x" }] }),
    )
    expect(text).toContain("- base, `run-1`: `no 'many'`\n")
  })
})

describe("failed", () => {
  it("a scenario that throws fails the run, on any side but the base", () => {
    const failure = { name: "select-all", message: "Error" }
    expect(failed({ failures: [] })).toBe(false)
    expect(failed({ failures: [{ contender: "base", ...failure }] })).toBe(false)
    for (const contender of ["head", "kysely", "drizzle"] as const)
      expect(failed({ failures: [{ contender, ...failure }] })).toBe(true)
  })
})
