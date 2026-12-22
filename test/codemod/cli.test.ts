import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { main } from "../../packages/codemod/src/cli.ts"

const OLD = `import { queryLimit } from "sumak"
import { text } from "sumak/schema"
import type { DDLNode, SelectNode } from "sumak"

queryLimit({ maxRows: 10 })
`
const NEW = `import { queryLimit } from "sumak"
import { text } from "sumak"
import type { SelectNode } from "sumak"
import type { DDLNode } from "sumak/ddl"

queryLimit({ maxRows: 10 })
`
const URL = "https://github.com/productdevbook/sumak/blob/main/MIGRATION.md"

let cwd: string
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "sumak-codemod-"))
})
afterEach(() => rmSync(cwd, { recursive: true, force: true }))

const put = (path: string, text: string) => {
  mkdirSync(dirname(join(cwd, path)), { recursive: true })
  writeFileSync(join(cwd, path), text)
}
const get = (path: string) => readFileSync(join(cwd, path), "utf8")
const run = (...args: string[]) => {
  const out: string[] = []
  const error: string[] = []
  const code = main(args, cwd, {
    out: (line) => out.push(line),
    error: (line) => error.push(line),
  })
  return { code, out: out.join("\n"), error: error.join("\n") }
}

describe("sumak-codemod 1.0", () => {
  it("rewrites the files and prints file:line and the heading of the rest", () => {
    put("src/a.ts", OLD)
    const { code, out, error } = run("1.0")
    expect(get("src/a.ts")).toBe(NEW)
    expect(code).toBe(0)
    expect(error).toBe("")
    expect(out).toContain("rewrote src/a.ts\n1 of 1 files changed")
    expect(out).toContain(
      `src/a.ts:6 queryLimit() limits the statement only, no longer its subqueries and CTEs\n  ${URL}#querylimit-limits-the-statement-only`,
    )
  })

  it("changes nothing the second time and prints the same notes", () => {
    put("a.ts", OLD)
    run("1.0")
    const { out } = run("1.0")
    expect(get("a.ts")).toBe(NEW)
    expect(out).toContain("0 of 1 files changed")
    expect(out).toContain("a.ts:6 queryLimit()")
  })

  it("writes nothing with --dry-run and counts the lines of the files as they are", () => {
    put("a.ts", OLD)
    const { code, out } = run("1.0", "--dry-run")
    expect(code).toBe(0)
    expect(get("a.ts")).toBe(OLD)
    expect(out).toContain("would rewrite a.ts\n1 of 1 files would change")
    expect(out).toContain("a.ts:5 queryLimit()")
  })

  it("reads the paths it is given, and no installed or built file", () => {
    for (const path of ["a/x.ts", "b/x.ts", "a/node_modules/p/x.ts", "a/dist/x.js", "a/.next/x.js"])
      put(path, OLD)
    put("a/readme.md", OLD)
    expect(run("1.0", "a").out).toContain("rewrote a/x.ts\n1 of 1 files changed")
    expect(get("a/x.ts")).toBe(NEW)
    for (const path of ["b/x.ts", "a/node_modules/p/x.ts", "a/dist/x.js", "a/.next/x.js"])
      expect(get(path)).toBe(OLD)
  })

  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd })
  const commit = () => {
    git("init", "--quiet")
    git("add", "--all")
    git("-c", "commit.gpgsign=false", "commit", "--quiet", "--message", "x")
  }

  it("leaves what git ignores and installed files, also when they are named", () => {
    put(".gitignore", "generated/\n*.gen.ts\n")
    for (const path of ["src/x.ts", "src/x.gen.ts", "generated/x.ts", "node_modules/p/x.ts"])
      put(path, OLD)
    commit()
    const { code, out } = run(
      "1.0",
      "src",
      "generated",
      "src/x.gen.ts",
      "node_modules/p",
      "node_modules/p/x.ts",
    )
    expect(code).toBe(0)
    expect(out).toContain("rewrote src/x.ts\n1 of 1 files changed")
    for (const path of ["src/x.gen.ts", "generated/x.ts", "node_modules/p/x.ts"])
      expect(get(path)).toBe(OLD)
  })

  it("rewrites nothing over uncommitted changes, unless told to", () => {
    put("src/a.ts", OLD)
    put("b.md", "1")
    commit()
    put("b.md", "2")
    const { code, error } = run("1.0", "src")
    expect(code).toBe(1)
    expect(error).toContain("error: the git tree has uncommitted changes")
    expect(get("src/a.ts")).toBe(OLD)
    expect(run("1.0", "src", "--dry-run").code).toBe(0)
    expect(run("1.0", "src", "--allow-dirty").code).toBe(0)
    expect(get("src/a.ts")).toBe(NEW)
    expect(run("1.0", "src").out).toContain("0 of 1 files changed")
  })

  it("names the files it cannot read", () => {
    put("bad.ts", "const = ")
    put("page.vue", '<script setup>\nimport { sql } from "sumak"\n</script>\n')
    put("plain.vue", "<template />\n")
    const { code, error } = run("1.0")
    expect(code).toBe(1)
    expect(error).toMatch(/^page\.vue: not read: .*\nbad\.ts: not read: /)
  })

  it.each<[args: string[], message: string]>([
    [[], "name the version to go to"],
    [["2.0"], 'there is no codemod for "2.0"'],
    [["1.0", "--dry"], "unknown option --dry"],
    [["1.0", "missing"], "missing does not exist"],
  ])("refuses %j", (args, message) => {
    put("a.ts", OLD)
    const { code, error } = run(...args)
    expect(code).toBe(1)
    expect(error).toBe(
      `error: ${message}\nusage: sumak-codemod 1.0 [paths] [--dry-run] [--allow-dirty]`,
    )
    expect(get("a.ts")).toBe(OLD)
  })

  it("prints its help", () => {
    const { code, out } = run("--help")
    expect(code).toBe(0)
    expect(out).toContain("sumak-codemod 1.0 [paths] [--dry-run] [--allow-dirty]")
  })
})
