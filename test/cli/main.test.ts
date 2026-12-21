import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { runCli } from "../../src/cli/main.ts"

// End-to-end for the CLI entry point — we drop a minimal sumak.config
// into a temp dir, run runCli() against it, and capture stdout/stderr.
// The config pipes through a mock driver so `migrate plan` can run
// without talking to a real database.

let tmp: string
let originalStdoutWrite: typeof process.stdout.write
let originalStderrWrite: typeof process.stderr.write
let stdoutBuf: string
let stderrBuf: string

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "sumak-cli-"))
  stdoutBuf = ""
  stderrBuf = ""
  originalStdoutWrite = process.stdout.write.bind(process.stdout)
  originalStderrWrite = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdoutBuf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
    return true
  }) as typeof process.stdout.write
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrBuf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
    return true
  }) as typeof process.stderr.write
})

afterEach(async () => {
  process.stdout.write = originalStdoutWrite
  process.stderr.write = originalStderrWrite
  await rm(tmp, { recursive: true, force: true })
})

async function writeConfig(contents: string): Promise<string> {
  const path = join(tmp, "sumak.config.mjs")
  await writeFile(path, contents, "utf8")
  return path
}

describe("runCli — help", () => {
  it("prints help when no command is given", async () => {
    const code = await runCli([])
    expect(code).toBe(1) // no command → exit 1
    expect(stdoutBuf).toMatch(/sumak —/)
    expect(stdoutBuf).toMatch(/migrate/)
  })

  it("prints help and exits 0 for --help", async () => {
    expect(await runCli(["--help"])).toBe(0)
    const code = await runCli(["help"])
    expect(code).toBe(0)
    expect(stdoutBuf).toMatch(/migrate/)
  })
})

describe("runCli — migrate plan", () => {
  it("emits DDL against an empty live schema", async () => {
    const path = await writeConfig(`
      import { defineConfig } from "${process.cwd()}/src/cli/index.ts"
      import { pgDialect } from "${process.cwd()}/src/dialect/pg.ts"
      import { serial, text } from "${process.cwd()}/src/schema/column.ts"
      import { defineSchema } from "${process.cwd()}/src/schema/define-schema.ts"

      const mockDriver = {
        connection: "single",
        capabilities: {
          dialect: "pg", transactions: "interactive", savepoints: true, isolation: [],
          stream: false, cancel: "local", namedStatements: false, settings: false, copy: false,
        },
        async query() { return [] },
        async execute() { return { affected: 0 } },
      }

      export default defineConfig({
        dialect: "pg",
        driver: () => mockDriver,
        schema: () => defineSchema({
          tables: {
            users: { id: serial().primaryKey(), name: text().notNull() },
          },
        }),
      })
    `)

    const code = await runCli(["migrate", "plan", "--config", path])
    expect(code).toBe(0)
    expect(stdoutBuf).toMatch(/CREATE TABLE/i)
    expect(stdoutBuf).toMatch(/users/)
  })

  it("reports no-op when before == after (only possible here because before is {})", async () => {
    const path = await writeConfig(`
      import { defineConfig } from "${process.cwd()}/src/cli/index.ts"
      import { defineSchema } from "${process.cwd()}/src/schema/define-schema.ts"
      export default defineConfig({
        dialect: "pg",
        driver: () => ({
          connection: "single",
        capabilities: {
          dialect: "pg", transactions: "interactive", savepoints: true, isolation: [],
          stream: false, cancel: "local", namedStatements: false, settings: false, copy: false,
        },
          async query(){return []},
          async execute(){return {affected:0}},
        }),
        schema: () => defineSchema({ tables: {} }),
      })
    `)

    const code = await runCli(["migrate", "plan", "--config", path])
    expect(code).toBe(0)
    expect(stdoutBuf).toMatch(/no changes/)
  })
})

describe("runCli — config", () => {
  it("exits 1 when migrate.driver is not a factory", async () => {
    const path = await writeConfig(`
      export default {
        dialect: "pg",
        driver: () => ({}),
        schema: () => ({}),
        migrate: { driver: "postgres://direct" },
      }
    `)
    expect(await runCli(["migrate", "plan", "--config", path])).toBe(1)
    expect(stderrBuf).toBe(
      `error: Config at ${path}: \`migrate.driver\` must be a factory, like \`driver\`.\n`,
    )
  })
})

describe("runCli — unknown command", () => {
  it("exits 1 with a helpful error", async () => {
    const path = await writeConfig(`
      import { defineConfig } from "${process.cwd()}/src/cli/index.ts"
      import { defineSchema } from "${process.cwd()}/src/schema/define-schema.ts"
      export default defineConfig({
        dialect: "pg",
        driver: () => ({ async query(){return []}, async execute(){return {affected:0}} }),
        schema: () => defineSchema({ tables: {} }),
      })
    `)

    const code = await runCli(["frobnicate", "--config", path])
    expect(code).toBe(1)
    expect(stderrBuf).toMatch(/Unknown command: frobnicate/)
  })
})

describe("runCli — flags", () => {
  it("exits 1 for an unknown flag and names the closest one", async () => {
    const code = await runCli(["migrate", "plan", "--allow-destrucive"])
    expect(code).toBe(1)
    expect(stderrBuf).toBe(
      "error: unknown flag --allow-destrucive (did you mean --allow-destructive?)\n",
    )
  })

  it("exits 1 for `sumak generate` and names what replaced it", async () => {
    expect(await runCli(["generate", "--out", "x.sql"])).toBe(1)
    expect(stderrBuf).toBe(
      "error: `sumak generate` is gone: `sumak migrate generate --name <name>` writes a migration file, `sumak migrate plan` prints the SQL.\n",
    )
  })

  it("exits 1 when --out has no value", async () => {
    const code = await runCli(["introspect", "--out"])
    expect(code).toBe(1)
    expect(stderrBuf).toBe("error: --out needs a value\n")
  })
})
