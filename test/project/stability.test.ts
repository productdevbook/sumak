import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

const read = (path: string) => readFileSync(path, "utf8")
const reports = readdirSync("api", { recursive: true, encoding: "utf8" })
  .map((name) => name.replaceAll("\\", "/"))
  .filter((name) => name.endsWith(".api.md"))
  .map((name) => ({ name, text: read(join("api", name)) }))

describe("STABILITY.md", () => {
  const promise = read("STABILITY.md")
  const rows = promise
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .slice(2)
    .map((line) =>
      line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim()),
    )

  it("states each promise and the release that may break it", () => {
    expect(rows).toEqual([
      ["A `stable` export changes in a way that breaks a caller", "a major"],
      [
        "A `stable` export is removed",
        "a major, after at least one minor in which it is `@deprecated`",
      ],
      ["An `experimental` export changes", "a minor"],
      ["The parameters or the meaning of generated SQL change", "a major"],
      [
        "The text of generated SQL changes: white space, parentheses, alias quoting",
        "not a breaking change",
      ],
      ["The minimum version of a runtime, TypeScript or a database goes up", "a major"],
    ])
    expect(promise).toContain("on the exports the API report marks `stable`")
  })

  it("rests on an API report with a file for each entry", () => {
    const { exports } = JSON.parse(read("package.json")) as { exports: Record<string, unknown> }
    const entries = Object.keys(exports).map((key) => (key === "." ? "sumak" : key.slice(2)))
    expect(reports.map(({ name }) => name).toSorted()).toEqual(
      entries.map((entry) => `${entry}.api.md`).toSorted(),
    )
  })

  it.each(reports)("has a mark on every export of $name", ({ text }) => {
    const exported = text.split(/^## /m).slice(1)
    for (const item of exported)
      expect(item.split("\n")[2], item.split("\n")[0]).toMatch(
        /^- stability: (?:stable|experimental)$/,
      )
  })

  it("links only files that exist", () => {
    const targets = [...promise.matchAll(/\]\(\.\/([^)#]+)/g)].map((match) => match[1]!)
    expect(targets.length).toBeGreaterThan(0)
    expect(targets.filter((target) => !existsSync(target))).toEqual([])
  })
})

describe("the exports of the published 0.3.0", () => {
  // Every export name of the .d.mts files that package.json names in sumak-0.3.0.tgz on npm.
  const published = read("test/project/exports-0.3.0.txt").trim().split("\n")
  const current = new Set(
    reports.flatMap(({ text }) => [...text.matchAll(/^## (.+)$/gm)].map((match) => match[1]!)),
  )
  const removed = published.filter((name) => !current.has(name))

  it("are compared with the current ones", () => {
    expect(published.length).toBeGreaterThan(300)
    expect(published).toContain("defineSchema")
    expect(current).toContain("defineSchema")
    expect(removed).toContain("camelCase")
  })

  it("are in MIGRATION.md when they are gone", () => {
    const guide = read("MIGRATION.md")
    const named = (name: string) => new RegExp(`(?<![\\w$])${name}(?![\\w$])`).test(guide)
    expect(removed.filter((name) => !named(name))).toEqual([])
  })
})
