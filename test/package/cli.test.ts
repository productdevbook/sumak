import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { unpackTarball } from "./tarball.ts"
import type { Unpacked } from "./tarball.ts"

let pkg: Unpacked
let dir: string

beforeAll(() => {
  pkg = unpackTarball()
  dir = mkdtempSync(join(tmpdir(), "sumak-bin-"))
}, 180_000)
afterAll(() => {
  pkg.remove()
  rmSync(dir, { recursive: true, force: true })
})

const TABLES = 2000

function sumak(name: string, extra: string, ...argv: string[]) {
  const dist = (path: string): string => pathToFileURL(join(pkg.dir, "dist", path)).href
  const sqlite = pathToFileURL(createRequire(import.meta.url).resolve("better-sqlite3")).href
  writeFileSync(
    join(dir, name),
    `import Database from "${sqlite}"
import { defineSchema, integer, sumak, text } from "${dist("index.mjs")}"
import { defineConfig } from "${dist("cli/index.mjs")}"
import { betterSqlite3Driver } from "${dist("drivers/better-sqlite3.mjs")}"
import { sqliteDialect } from "${dist("sqlite.mjs")}"

${extra}
const tables = Object.fromEntries(
  Array.from({ length: ${TABLES} }, (_, i) => [
    "table_number_" + i,
    { id: integer().primaryKey(), title: text().notNull(), body: text(), note: text() },
  ]),
)
export default defineConfig({
  db: () => sumak({
    dialect: sqliteDialect(),
    driver: betterSqlite3Driver(new Database(":memory:")),
    schema: defineSchema({ tables }),
  }),
})
`,
  )
  const started = Date.now()
  const run = spawnSync(
    process.execPath,
    [join(pkg.dir, "bin", "sumak.mjs"), ...argv, "--config", name],
    { cwd: dir, encoding: "utf8", maxBuffer: 1 << 28 },
  )
  return { ...run, took: Date.now() - started }
}

describe("bin/sumak.mjs", () => {
  it("writes the whole plan to a pipe and ends by itself", () => {
    const { status, stdout, stderr } = sumak("plain.mjs", "", "migrate", "plan")
    expect(stdout.length).toBeGreaterThan(200_000)
    expect(stdout.match(/^CREATE TABLE /gm)).toHaveLength(TABLES)
    expect(stdout.endsWith(";\n\n")).toBe(true)
    expect(stderr).not.toContain("still open")
    expect(status).toBe(0)
  }, 30_000)

  it("ends after five seconds when something keeps the process alive", () => {
    const open = sumak("held.mjs", "setInterval(() => {}, 1000)", "migrate", "check")
    expect(open.status).toBe(2)
    expect(open.took).toBeGreaterThanOrEqual(5000)
    expect(open.stderr).toContain("warning: a connection is still open\n")
  }, 30_000)
})
