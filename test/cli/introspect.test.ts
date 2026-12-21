import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { runCli } from "../../src/cli/main.ts"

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
  const src = `${process.cwd()}/src`
  const path = join(dir, "sumak.config.mjs")
  await writeFile(
    path,
    `
    import { createRequire } from "node:module"
    import { defineConfig } from "${src}/cli/index.ts"
    import { betterSqlite3Driver } from "${src}/drivers/better-sqlite3.ts"
    import { integer } from "${src}/schema/column.ts"
    import { defineSchema } from "${src}/schema/define-schema.ts"

    const Database = createRequire("${process.cwd()}/package.json")("better-sqlite3")
    const raw = new Database(":memory:")
    raw.exec("CREATE TABLE users (id integer PRIMARY KEY, at datetime)")
    raw.exec("CREATE TABLE other_svc_users (id integer PRIMARY KEY)")

    export default defineConfig({
      dialect: "sqlite",
      driver: () => betterSqlite3Driver(raw),
      schema: () => defineSchema({ tables: { users: { id: integer().primaryKey() } } }),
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

  it("refuses the configured outFile too, and --print does not touch it", async () => {
    const out = join(dir, "schema.ts")
    await writeFile(out, "// mine")
    const config = await configure(`outFile: ${JSON.stringify(out)},`)
    expect(await runCli(["introspect", "--config", config])).toBe(1)
    expect(stderr).toContain("exists; pass --force to overwrite it")
    expect(await runCli(["introspect", "--config", config, "--print"])).toBe(0)
    expect(stdout).toContain("users: {")
    expect(await readFile(out, "utf8")).toBe("// mine")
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
