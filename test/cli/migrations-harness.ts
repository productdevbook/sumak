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

import { afterEach, beforeEach } from "vitest"
import type { vi as Vi } from "vitest"

import type { Flags } from "../../src/cli/args.ts"
import type { CliEnvironment } from "../../src/cli/config.ts"
import { runCli } from "../../src/cli/main.ts"
import type { Driver } from "../../src/driver/types.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { SQLDialect } from "../../src/types.ts"
import { cliConfig, recordingIo, runMigrate } from "./cli-config.ts"
import type { AnySchema, RecordingIo } from "./cli-config.ts"

export type Database = BetterSqlite3Database & { close(): void; exec(sql: string): void }

const { default: Sqlite } = (await import("better-sqlite3" as string)) as {
  default: new (path: string) => Database
}

export const openSqlite = (path = ":memory:"): Database => new Sqlite(path)

export const sqliteTables = (db: Database): string[] =>
  (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[]
  ).map((r) => r.name)

type Over = Parameters<typeof recordingIo>[0]

/**
 * A migrations directory of its own for each test, the clock at 2026-12-18 14:30:00, and the output
 * and the questions of the last command.
 * The test file hands `vi` over, by which vitest.config.ts gives it a module graph of its own.
 */
export function migrationsHarness(vi: typeof Vi) {
  const h = {
    dir: "",
    stdout: "",
    stderr: "",
    questions: [] as readonly string[],
    path: (name: string): string => join(h.dir, name),
    read: (name: string): string => readFileSync(join(h.dir, name), "utf8"),
    write(name: string, content: string): void {
      mkdirSync(h.dir, { recursive: true })
      writeFileSync(join(h.dir, name), content)
    },
    remove: (name: string): void => rmSync(join(h.dir, name)),
    files: (): string[] =>
      existsSync(h.dir)
        ? readdirSync(h.dir)
            .filter((f) => f.endsWith(".sql"))
            .sort()
        : [],
    snapshots: (): string[] => readdirSync(join(h.dir, "meta")).sort(),
    config(
      dialect: SQLDialect,
      schema: AnySchema,
      driver?: () => Driver,
      extra: CliEnvironment = {},
    ): CliEnvironment {
      return cliConfig({
        dialect,
        schema: () => schema,
        ...(driver === undefined ? {} : { driver }),
        migrations: h.dir,
        ...extra,
      })
    },
    run: (config: CliEnvironment, sub: string, flags: Flags = {}, over?: Over): Promise<number> =>
      record((io) => runMigrate(config, sub, flags, io), over),
    /** The whole command line, with a config file. */
    cli: (argv: readonly string[], over?: Over): Promise<number> =>
      record((io) => runCli(argv, io), over),
    generate: (
      config: CliEnvironment,
      name: string,
      flags: Flags = {},
      over?: Over,
    ): Promise<number> => h.run(config, "generate", { name, ...flags }, over),
  }

  async function record(run: (io: RecordingIo) => Promise<number>, over?: Over): Promise<number> {
    const io = recordingIo(over)
    try {
      return await run(io)
    } finally {
      h.stdout = io.out
      h.stderr = io.err
      h.questions = io.questions
    }
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-12-18T14:30:00Z"), toFake: ["Date"] })
    h.dir = join(mkdtempSync(join(tmpdir(), "sumak-ops-")), "migrations")
    h.stdout = ""
    h.stderr = ""
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(join(h.dir, ".."), { recursive: true, force: true })
  })
  return h
}

export const posts = (columns: Record<string, any> = {}) =>
  defineSchema({
    tables: { posts: { id: integer().primaryKey(), title: text().notNull(), ...columns } },
  })

export const rejection = (promise: Promise<unknown>): Promise<Error> =>
  promise.then(
    () => {
      throw new Error("the command did not fail")
    },
    (error: unknown) => error as Error,
  )
