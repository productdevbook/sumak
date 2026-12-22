import { execFileSync, spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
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

const out = join(dir, "out")

function run(base: string, ...more: string[]): { report: Report; text: string } {
  const summary = join(dir, "summary.md")
  rmSync(summary, { force: true })
  rmSync(out, { recursive: true, force: true })
  const times = ["--rounds", "1", "--warm", "1", "--slice", "1"]
  const { status, stderr } = spawnSync(
    process.execPath,
    ["bench/measure.ts", "--base", base, ...times, "--out", out, "--summary", summary, ...more],
    { encoding: "utf8" },
  )
  expect(status, stderr).toBe(0)
  return {
    report: JSON.parse(readFileSync(join(out, "results.json"), "utf8")) as Report,
    text: readFileSync(summary, "utf8"),
  }
}

describe("bench/measure.ts", () => {
  it("measures every scenario for all four, the first calls, the cold starts and the sizes", () => {
    const { report, text } = run(".")
    expect(readFileSync(join(out, "report.md"), "utf8")).toBe(text)
    expect(readdirSync(out).toSorted()).toEqual(["report.md", "results.json"])
    expect(report.failures).toEqual([])
    const names = report.rows.map(({ name }) => name)
    expect(names).toEqual(expect.arrayContaining(cases.map(({ name }) => name)))
    for (const dialect of ["pg", "mysql", "sqlite", "mssql"]) {
      expect(names).toContain(`cold-${dialect}`)
      expect(names).toContain(`cold-${dialect}-bundled`)
    }
    expect(report.rows.filter(({ group }) => group === "first").map(({ name }) => name)).toEqual([
      "first-100-select-where-eq",
      "first-100-join-2-tables",
      "first-100-insert-values",
      "first-100-prepared-select-where-eq",
      "first-100-run-1",
    ])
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

  it("--profile says where the head spends its time, and --rounds 0 makes only that", () => {
    const { report, text } = run(".", "--rounds", "0", "--profile", "--profile-ms", "100")
    expect(report.failures).toEqual([])
    expect(report.rows).toEqual([])
    expect(report.profiles.map(({ name }) => name)).toEqual([
      "select-all",
      "select-where-eq",
      "select-where-in-large",
      "join-2-tables",
      "insert-many-100",
      "prepared-select-where-eq",
      "run-1",
      "fresh-select-where-eq",
      "fresh-update-where",
    ])
    for (const { name, calls, bySelf, byTotal } of report.profiles) {
      expect(calls, name).toBeGreaterThan(0)
      expect(existsSync(join(out, `${name}.cpuprofile`)), name).toBe(true)
      expect(text).toContain(`<code>${name}</code>`)
      for (const functions of [bySelf, byTotal]) {
        expect(functions.length, name).toBeGreaterThan(0)
        expect(functions.length, name).toBeLessThanOrEqual(25)
      }
    }
    const compiled = report.profiles.find(({ name }) => name === "select-where-in-large")!
    expect(compiled.byTotal.some(({ at }) => /^src\/.+\.ts:\d+$/.test(at))).toBe(true)

    expect(report.coldPhases!.map(({ name }) => name)).toEqual([
      "reading and compiling the bundle",
      "module evaluation of the library",
      "the schema and the instance",
      "the first query",
    ])
    for (const { name, ms } of report.coldPhases!) {
      for (const contender of ["base", "head", "kysely", "drizzle"] as const) {
        expect(ms[contender], `${name}, ${contender}`).toHaveLength(15)
        for (const time of ms[contender]!) expect(time).toBeGreaterThanOrEqual(0)
      }
      expect(text).toContain(`| ${name} |`)
    }
    for (let i = 1; i <= 8; i++)
      expect(existsSync(join(out, `cold-pg-bundled-${i}.cpuprofile`)), String(i)).toBe(true)
    const lines = report.coldPhases!.flatMap(({ byTotal }) => byTotal.map(({ at }) => at))
    expect(lines.some((at) => /^src\/.+\.ts:\d+$/.test(at))).toBe(true)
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
