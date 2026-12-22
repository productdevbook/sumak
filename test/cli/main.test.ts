import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { runCli } from "../../src/cli/main.ts"
import { recordingIo, ROOT } from "./cli-config.ts"
import type { RecordingIo } from "./cli-config.ts"

let dir: string
let io: RecordingIo

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sumak-cli-"))
  io = recordingIo({ cwd: dir })
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** A config whose driver answers every query with no row. */
async function writeConfig(tables: string): Promise<void> {
  const src = `${ROOT}/src`
  await writeFile(
    join(dir, "sumak.config.mjs"),
    `
    import { pgDialect } from "${src}/dialect/pg.ts"
    import { serial, text } from "${src}/schema/column.ts"
    import { defineSchema } from "${src}/schema/define-schema.ts"
    import { sumak } from "${src}/sumak.ts"

    const driver = {
      connection: "single",
      capabilities: {
        dialect: "pg", transactions: "interactive", savepoints: true, isolation: [],
        stream: false, cancel: "local", namedStatements: false, settings: false, copy: false,
      },
      async query() { return [] },
      async execute() { return { affected: 0 } },
    }
    const schema = defineSchema({ tables: ${tables} })
    export default { db: sumak({ dialect: pgDialect(), schema, driver }) }
  `,
    "utf8",
  )
}

describe("runCli without a config", () => {
  it("prints help and exits 1 when no command is given", async () => {
    expect(await runCli([], io)).toBe(1)
    expect(io.out).toMatch(/^sumak —/)
    expect(io.err).toBe("")
  })

  it.each([["--help"], ["-h"], ["help"]])("prints help and exits 0 for %s", async (word) => {
    expect(await runCli([word], io)).toBe(0)
    expect(io.out).toMatch(/\n {2}0 done\n {2}1 an error.*\n {2}2 a check found a difference/)
    expect(io.err).toBe("")
  })

  it("prints the version of package.json", async () => {
    const { version } = JSON.parse(await readFile("package.json", "utf8")) as { version: string }
    expect(await runCli(["--version"], io)).toBe(0)
    expect(io.out).toBe(`${version}\n`)
    expect(io.err).toBe("")
  })

  it.each([
    [["migrate"], "migrate needs a subcommand"],
    [["migrate", "up", "prod"], "unexpected argument prod"],
    [["migrate", "push", "-y"], "unknown flag -y"],
    [["migrate", "generate", "--name", "a", "--name", "b"], "--name is given twice"],
    [["migrate", "plan", "--name", "a"], "--name is not a flag of migrate plan"],
    [["frobnicate"], "Unknown command: frobnicate"],
  ])("exits 1 for %j and loads no config", async (argv, message) => {
    expect(await runCli(argv, io)).toBe(1)
    expect(io.err).toContain(`error: ${message}`)
    expect(io.err).not.toContain("config")
    expect(io.out).toBe("")
  })

  it("exits 1 for `sumak generate` and names what replaced it", async () => {
    expect(await runCli(["generate", "--out", "x.sql"], io)).toBe(1)
    expect(io.err).toBe(
      "error: `sumak generate` is gone: `sumak migrate generate --name <name>` writes a migration file, `sumak migrate plan` prints the SQL.\n",
    )
  })
})

describe("runCli with a config", () => {
  it("emits DDL against an empty live schema", async () => {
    await writeConfig("{ users: { id: serial().primaryKey(), name: text().notNull() } }")
    expect(await runCli(["migrate", "plan"], io)).toBe(0)
    expect(io.out).toMatch(/CREATE TABLE "users"/)
  })

  it("reports no changes for an empty schema", async () => {
    await writeConfig("{}")
    expect(await runCli(["migrate", "plan"], io)).toBe(0)
    expect(io.out).toBe("-- no changes\n")
  })
})

describe("runCli and an error nobody expected", () => {
  beforeEach(() =>
    writeFile(
      join(dir, "sumak.config.mjs"),
      `export default {
  db() { throw new TypeError("line one\\nline two", { cause: new Error("the cause") }) },
}`,
      "utf8",
    ),
  )

  it("prints one line and names --verbose", async () => {
    expect(await runCli(["migrate", "plan"], io)).toBe(1)
    expect(io.out).toBe("")
    expect(io.err).toBe("error: TypeError: line one\nrun with --verbose for the stack\n")
  })

  it("prints the stack and the causes with --verbose", async () => {
    expect(await runCli(["migrate", "plan", "--verbose"], io)).toBe(1)
    expect(io.err).toMatch(/^error: line one\nline two\nTypeError: line one\nline two\n\s+at /)
    expect(io.err).toContain("caused by: Error: the cause")
  })
})

describe("the colour of a diagnostic", () => {
  const ESCAPE = "\u001B["
  const err = async (over: Parameters<typeof recordingIo>[0]): Promise<string> => {
    const own = recordingIo({ cwd: dir, ...over })
    await runCli(["migrate"], own)
    return own.err
  }

  it("is there on a terminal only, and NO_COLOR turns it off", async () => {
    const plain = await err({})
    expect(plain).toMatch(/^error: /)
    const coloured = await err({ isTTY: true })
    expect(coloured.startsWith(`${ESCAPE}31merror:${ESCAPE}39m `)).toBe(true)
    expect(coloured.replace(`${ESCAPE}31m`, "").replace(`${ESCAPE}39m`, "")).toBe(plain)
    expect(await err({ isTTY: true, env: { NO_COLOR: "1" } })).toBe(plain)
    expect(await err({ isTTY: true, env: { NO_COLOR: "" } })).toBe(coloured)
  })
})
