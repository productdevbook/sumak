import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { runCli } from "../../src/cli/main.ts"
import { ROOT } from "./cli-config.ts"

let dir: string
let stdout: string
let stderr: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sumak-introspect-"))
  stdout = ""
  stderr = ""
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string) => {
    stdout += chunk
    return true
  }) as typeof process.stdout.write)
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
    stderr += chunk
    return true
  }) as typeof process.stderr.write)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true })
})

const configure = async (extra = ""): Promise<string> => {
  const src = `${ROOT}/src`
  const path = join(dir, "sumak.config.mjs")
  await writeFile(
    path,
    `
    import { createRequire } from "node:module"
    import { defineConfig } from "${src}/cli/index.ts"
    import { betterSqlite3Driver } from "${src}/drivers/better-sqlite3.ts"
    import { sqliteDialect } from "${src}/dialect/sqlite.ts"
    import { integer } from "${src}/schema/column.ts"
    import { defineSchema } from "${src}/schema/define-schema.ts"
    import { sumak } from "${src}/sumak.ts"

    const Database = createRequire("${ROOT}/package.json")("better-sqlite3")
    const schema = defineSchema({ tables: { users: { id: integer().primaryKey() } } })

    export default defineConfig({
      db() {
        const raw = new Database(":memory:")
        raw.exec("CREATE TABLE users (id integer PRIMARY KEY, at datetime)")
        raw.exec("CREATE TABLE other_svc_users (id integer PRIMARY KEY)")
        return sumak({ dialect: sqliteDialect(), driver: betterSqlite3Driver(raw), schema })
      },
      ${extra}
    })
  `,
  )
  return path
}

describe("sumak introspect --out", () => {
  it("writes a new file", async () => {
    const out = join(dir, "schema.ts")
    expect(await runCli(["introspect", "--config", await configure(), "--out", out])).toBe(0)
    expect(await readFile(out, "utf8")).toContain("users: {")
  })

  it("refuses to overwrite a file, and overwrites it with --force", async () => {
    const out = join(dir, "schema.ts")
    await writeFile(out, "// mine")
    const config = await configure()
    expect(await runCli(["introspect", "--config", config, "--out", out])).toBe(1)
    expect(stderr).toBe(`error: ${out} exists; pass --force to overwrite it\n`)
    expect(await readFile(out, "utf8")).toBe("// mine")

    expect(await runCli(["introspect", "--config", config, "--out", out, "--force"])).toBe(0)
    expect(await readFile(out, "utf8")).toContain("users: {")
  })

  it("refuses the configured introspect.outFile too, and --print does not touch it", async () => {
    const out = join(dir, "schema.ts")
    await writeFile(out, "// mine")
    const config = await configure(`introspect: { outFile: ${JSON.stringify(out)} },`)
    expect(await runCli(["introspect", "--config", config])).toBe(1)
    expect(stderr).toContain("exists; pass --force to overwrite it")
    expect(await runCli(["introspect", "--config", config, "--print"])).toBe(0)
    expect(stdout).toContain("users: {")
    expect(await readFile(out, "utf8")).toBe("// mine")
  })
})

describe("sumak introspect --check", () => {
  it("exits 0 for the file as written, with CRLF too, and 2 when it differs or is missing", async () => {
    const out = join(dir, "schema.ts")
    const config = await configure(`introspect: { outFile: ${JSON.stringify(out)} },`)
    const check = () => runCli(["introspect", "--check", "--config", config])
    expect(await check()).toBe(2)
    expect(stderr).toContain(`${out} does not exist; sumak introspect --force writes it\n`)
    await expect(readFile(out, "utf8")).rejects.toThrow()

    expect(await runCli(["introspect", "--config", config])).toBe(0)
    expect(await check()).toBe(0)
    const code = await readFile(out, "utf8")
    await writeFile(out, code.replaceAll("\n", "\r\n"))
    expect(await check()).toBe(0)

    await writeFile(out, `${code}// mine\n`)
    stderr = ""
    expect(await runCli(["introspect", "--check", "--force", "--config", config])).toBe(2)
    expect(stderr).toContain(`${out} differs from the database`)
    expect(await readFile(out, "utf8")).toBe(`${code}// mine\n`)
    expect(stdout).toBe("")
  })

  it("exits 1 without a file to compare, and with --print", async () => {
    const config = await configure()
    for (const argv of [[], ["--out", join(dir, "schema.ts"), "--print"]]) {
      expect(await runCli(["introspect", "--check", ...argv, "--config", config])).toBe(1)
      expect(stderr).toContain("error: introspect --check compares a file: pass --out <path>")
      stderr = ""
    }
  })
})

describe("sumak introspect with a config", () => {
  it("prints a warning for each customType, naming the column", async () => {
    await runCli(["introspect", "--config", await configure()])
    expect(stderr).toBe(
      'warning: column "users.at" has the type datetime, which no column factory prints; it is a customType\n',
    )
  })

  it("applies include and exclude", async () => {
    const config = await configure(`introspect: {
      include: ["*users"],
      exclude: ["other_svc_*"],
    },`)
    expect(await runCli(["introspect", "--config", config])).toBe(0)
    expect(stdout).toContain("  users: {")
    expect(stdout).not.toContain("other_svc_users")
  })

  it("exits 1 with the message of a wrong option", async () => {
    const config = await configure('introspect: { types: { "users.gone": "A from ./a" } },')
    expect(await runCli(["introspect", "--config", config])).toBe(1)
    expect(stderr).toContain('error: types: "users.gone" names no introspected column')
  })
})

describe("sumak migrate with migrate.exclude", () => {
  it("does not list an excluded table", async () => {
    const config = await configure('migrate: { exclude: ["other_svc_*"] },')
    expect(await runCli(["migrate", "plan", "--config", config])).toBe(0)
    expect(stdout).not.toContain("other_svc_users")
    expect(stderr).not.toContain("other_svc_users")
  })

  it("exits 1 when the schema declares an excluded table", async () => {
    const config = await configure('migrate: { exclude: ["users"] },')
    expect(await runCli(["migrate", "plan", "--config", config])).toBe(1)
    expect(stderr).toBe(
      'error: the schema declares the table "users", which the exclude pattern "users" leaves out; remove one of them\n',
    )
  })
})
