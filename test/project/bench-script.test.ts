import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { cases } from "../../bench/src/cases.ts"
import type { Report } from "../../bench/src/report.ts"

const dir = mkdtempSync(join(tmpdir(), "sumak-bench-"))

beforeAll(() => {
  if (!existsSync("dist/index.mjs")) execFileSync(join("node_modules", ".bin", "tsdown"), [])
}, 180_000)

afterAll(() => rmSync(dir, { recursive: true, force: true }))

function run(base: string): { report: Report; text: string } {
  const out = join(dir, "results.json")
  const summary = join(dir, "summary.md")
  rmSync(summary, { force: true })
  const times = ["--rounds", "1", "--warm", "1", "--slice", "1"]
  const { status, stderr } = spawnSync(
    process.execPath,
    ["bench/measure.ts", "--base", base, ...times, "--out", out, "--summary", summary],
    { encoding: "utf8" },
  )
  expect(status, stderr).toBe(0)
  return {
    report: JSON.parse(readFileSync(out, "utf8")) as Report,
    text: readFileSync(summary, "utf8"),
  }
}

describe("bench/measure.ts", () => {
  it("measures every scenario for all four, the cold starts and the sizes", () => {
    const { report, text } = run(".")
    expect(report.failures).toEqual([])
    const names = report.rows.map(({ name }) => name)
    expect(names).toEqual(expect.arrayContaining(cases.map(({ name }) => name)))
    for (const dialect of ["pg", "mysql", "sqlite", "mssql"]) {
      expect(names).toContain(`cold-${dialect}`)
      expect(names).toContain(`cold-${dialect}-bundled`)
    }
    for (const { name, samples } of report.rows) {
      for (const contender of ["base", "head", "kysely", "drizzle"] as const) {
        expect(samples[contender], `${name}, ${contender}`).toHaveLength(1)
        expect(samples[contender]![0], `${name}, ${contender}`).toBeGreaterThan(0)
      }
      expect(text).toContain(`| \`${name}\` |`)
    }
    expect(report.sizes.map(({ dialect }) => dialect)).toEqual(["pg", "mysql", "sqlite", "mssql"])
    for (const { gzip } of report.sizes) {
      expect(gzip.base).toBe(gzip.head)
      for (const size of [gzip.head, gzip.kysely, gzip.drizzle]) expect(size).toBeGreaterThan(5_000)
    }
    expect(existsSync(".bench")).toBe(false)
  }, 300_000)

  it("a base that cannot run the scenarios is left out and fails nothing", () => {
    const old = join(dir, "old")
    mkdirSync(join(old, "dist"), { recursive: true })
    writeFileSync(join(old, "dist", "index.mjs"), "export {}\n")
    const { report, text } = run(old)
    expect(report.failures.map(({ contender, name }) => [contender, name])).toEqual([
      ["base", "every scenario"],
    ])
    expect(text).toContain("### Not measured")
    for (const { samples } of report.rows) {
      expect(samples.base).toBeUndefined()
      expect(samples.head).toHaveLength(1)
    }
  }, 300_000)
})
