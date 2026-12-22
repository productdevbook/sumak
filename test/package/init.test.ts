import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { INIT_DRIVERS } from "../../src/cli/init-files.ts"
import { unpackTarball } from "./tarball.ts"
import type { Unpacked } from "./tarball.ts"

let pkg: Unpacked
let root: string

/** `pg` on a PGlite in the directory DATABASE_URL names, which outlives the process. */
const POOL = `import { PGlite } from "@electric-sql/pglite"

let opened
const run = async (statement, given) => {
  const { text, values } = typeof statement === "string" ? { text: statement, values: given } : statement
  opened ??= new PGlite(process.env.DATABASE_URL)
  const r = await opened.query(text, values ?? [])
  return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length, command: text }
}
export class Pool {
  query = run
  connect = async () => ({ query: run, release() {} })
  end = async () => opened?.close()
}
`

beforeAll(() => {
  pkg = unpackTarball()
  root = mkdtempSync(join(tmpdir(), "sumak-init-"))
  const modules = join(root, "node_modules")
  mkdirSync(join(modules, "@electric-sql"), { recursive: true })
  cpSync(pkg.dir, join(modules, "sumak"), { recursive: true })
  for (const name of ["@types", "@electric-sql/pglite", "better-sqlite3", "mysql2"]) {
    symlinkSync(resolve("node_modules", name), join(modules, name), "junction")
  }
  mkdirSync(join(modules, "pg"))
  writeFileSync(
    join(modules, "pg", "package.json"),
    JSON.stringify({ name: "pg", version: "0.0.0", type: "module", exports: "./index.js" }),
  )
  writeFileSync(join(modules, "pg", "index.js"), POOL)
  writeFileSync(join(root, "package.json"), JSON.stringify({ private: true, type: "module" }))
}, 180_000)

afterAll(() => {
  pkg.remove()
  rmSync(root, { recursive: true, force: true })
})

const project = (dialect: string, driver: string): string => join(root, `${dialect}-${driver}`)

function sumak(cwd: string, ...argv: string[]) {
  const bin = join(root, "node_modules", "sumak", "bin", "sumak.mjs")
  const env = { ...process.env, DATABASE_URL: join(cwd, "pgdata") }
  const { status, stdout, stderr } = spawnSync(process.execPath, [bin, ...argv], {
    cwd,
    env,
    encoding: "utf8",
  })
  return { status, stdout, stderr }
}

function write(dialect: string, driver: string): string {
  const cwd = project(dialect, driver)
  mkdirSync(cwd, { recursive: true })
  const { status, stderr } = sumak(cwd, "init", "--force", "--dialect", dialect, "--driver", driver)
  expect({ status, stderr }).toEqual({ status: 0, stderr: expect.stringContaining("wrote") })
  return cwd
}

const pairs = Object.entries(INIT_DRIVERS).flatMap(([dialect, drivers]) =>
  Object.entries(drivers).map(([driver, { adapter }]) => ({ dialect, driver, adapter })),
)

describe("the files of sumak init", () => {
  // The type check needs the client's own types; those of postgres and libsql are not installed.
  const TYPED = ["pg", "pglite", "mysql2", "better-sqlite3", "node-sqlite", "mssql"]

  it("type-check for every pair whose adapter is in the package", () => {
    const shipped = pairs.filter(({ adapter }) => `./drivers/${adapter}` in pkg.manifest.exports)
    expect(shipped.length).toBeGreaterThanOrEqual(4)
    for (const { dialect, driver } of shipped.filter((p) => TYPED.includes(p.driver))) {
      const cwd = write(dialect, driver)
      const compilerOptions = {
        target: "es2023",
        lib: ["es2023"],
        types: ["node"],
        module: "nodenext",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        allowImportingTsExtensions: true,
        verbatimModuleSyntax: true,
        erasableSyntaxOnly: true,
      }
      writeFileSync(
        join(cwd, "tsconfig.json"),
        JSON.stringify({ compilerOptions, include: ["sumak.config.ts", "src"] }),
      )
      const tsc = resolve("node_modules/typescript/bin/tsc")
      const { status, stdout } = spawnSync(process.execPath, [tsc, "-p", cwd], { encoding: "utf8" })
      expect({ dialect, driver, status, stdout }).toEqual({
        dialect,
        driver,
        status: 0,
        stdout: "",
      })
    }
  }, 120_000)

  it("refuse a pair whose adapter is not in the package", () => {
    for (const { dialect, driver, adapter } of pairs) {
      if (`./drivers/${adapter}` in pkg.manifest.exports) continue
      const { status, stderr } = sumak(root, "init", "--dialect", dialect, "--driver", driver)
      expect(status).toBe(1)
      expect(stderr).toContain(`error: --driver for ${dialect} is one of `)
    }
  })

  const LOCAL = ["pg", "pglite", "better-sqlite3", "node-sqlite"]

  it("run push, after which plan --check exits 0", () => {
    const shipped = pairs.filter(
      ({ driver, adapter }) =>
        LOCAL.includes(driver) && `./drivers/${adapter}` in pkg.manifest.exports,
    )
    expect(shipped.map((p) => p.driver)).toEqual(expect.arrayContaining(["pg", "better-sqlite3"]))
    for (const { dialect, driver } of shipped) {
      const cwd = write(dialect, driver)
      expect(sumak(cwd, "migrate", "plan", "--check").status).toBe(2)
      const pushed = sumak(cwd, "migrate", "push", "--yes")
      expect(pushed).toMatchObject({ status: 0, stderr: expect.stringContaining("applied 1 step") })
      expect(sumak(cwd, "migrate", "plan", "--check")).toMatchObject({
        status: 0,
        stdout: "-- no changes\n",
      })
    }
  }, 120_000)
})
