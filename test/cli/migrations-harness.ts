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

import { migrateCommand } from "../../src/cli/commands/migrate.ts"
import type { CliConfig, SchemaSource } from "../../src/cli/config.ts"
import type { Driver } from "../../src/driver/types.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"

export type Database = BetterSqlite3Database & { close(): void; exec(sql: string): void }

const { default: Sqlite } = (await import("better-sqlite3" as string)) as {
  default: new (path: string) => Database
}

export const openSqlite = (): Database => new Sqlite(":memory:")

export const sqliteTables = (db: Database): string[] =>
  (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[]
  ).map((r) => r.name)

type Flags = Record<string, string | boolean>

/**
 * A migrations directory of its own for each test, the clock at 2026-12-18 14:30:00, and the output.
 * The test file hands `vi` over, by which vitest.config.ts gives it a module graph of its own.
 */
export function migrationsHarness(vi: typeof Vi) {
  const h = {
    dir: "",
    stdout: "",
    stderr: "",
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
      dialect: CliConfig["dialect"],
      schema: SchemaSource,
      driver?: () => Driver,
      extra: Partial<CliConfig> = {},
    ): CliConfig {
      const noDatabase = (): Driver => {
        throw new Error("a database was opened")
      }
      return {
        dialect,
        driver: driver ?? noDatabase,
        schema: () => schema,
        migrations: h.dir,
        ...extra,
      }
    },
    async run(config: CliConfig, sub: string, flags: Flags = {}): Promise<number> {
      h.stdout = ""
      h.stderr = ""
      return migrateCommand(config, { flags, positional: [sub] })
    },
    generate: (config: CliConfig, name: string, flags: Flags = {}): Promise<number> =>
      h.run(config, "generate", { name, ...flags }),
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-12-18T14:30:00Z"), toFake: ["Date"] })
    h.dir = join(mkdtempSync(join(tmpdir(), "sumak-ops-")), "migrations")
    h.stdout = ""
    h.stderr = ""
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string) => {
      h.stdout += chunk
      return true
    }) as typeof process.stdout.write)
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
      h.stderr += chunk
      return true
    }) as typeof process.stderr.write)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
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
