import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { generateCommand } from "../../src/cli/commands/generate.ts"
import { migrateCommand } from "../../src/cli/commands/migrate.ts"
import type { CliConfig } from "../../src/cli/config.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Driver } from "../../src/driver/types.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { MigrationLockTimeoutError } from "../../src/migrate/lock.ts"
import { applyMigration, MigrationStepError } from "../../src/migrate/runner.ts"
import { integer } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

type Database = BetterSqlite3Database & { close(): void }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Sqlite = (await import("better-sqlite3" as any)).default as new (
  path: string,
  options?: { timeout?: number },
) => Database

let dir: string
let mine: Database
let other: Database
let seen: number[]

const wait = () => (mine.prepare("PRAGMA busy_timeout").all()[0] as { timeout: number }).timeout
const tables = () => mine.prepare("SELECT name FROM sqlite_master").all()
const table = { lks: { id: integer() } }

/** Reads the busy timeout of the connection at every CREATE TABLE. */
const watched = (): Driver => {
  const inner = betterSqlite3Driver(mine)
  return {
    ...inner,
    async execute(sql, params) {
      if (sql.startsWith("CREATE TABLE")) seen.push(wait())
      return inner.execute(sql, params)
    },
  }
}
const instance = () =>
  sumak({
    dialect: sqliteDialect(),
    driver: watched(),
    schema: defineSchema({ tables: {} }),
  })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sumak-lock-"))
  mine = new Sqlite(join(dir, "db.sqlite"), { timeout: 1234 })
  other = new Sqlite(join(dir, "db.sqlite"))
  seen = []
})

afterEach(() => {
  vi.restoreAllMocks()
  mine.close()
  other.close()
  rmSync(dir, { recursive: true, force: true })
})

describe("the migration lock on a SQLite file", () => {
  it("waits lockTimeoutMs for another writer, then says so and puts the busy timeout back", async () => {
    other.exec("BEGIN IMMEDIATE")
    const started = Date.now()
    const error = (await applyMigration(instance(), {}, table, { lockTimeoutMs: 200 }).catch(
      (e: unknown) => e,
    )) as MigrationLockTimeoutError
    expect(error).toBeInstanceOf(MigrationLockTimeoutError)
    expect(error.message).toBe('could not take the migration lock "sumak-migrate" within 200 ms')
    expect(error.cause).toMatchObject({ kind: "timeout", nativeCode: "SQLITE_BUSY" })
    expect(Date.now() - started).toBeGreaterThanOrEqual(150)
    expect(seen).toEqual([])
    expect(wait()).toBe(1234)

    other.exec("ROLLBACK")
    expect((await applyMigration(instance(), {}, table, { lockTimeoutMs: 200 })).applied).toBe(1)
    expect(seen).toEqual([1234])
    expect(wait()).toBe(1234)
  })

  it("ddlLockTimeoutMs holds during the steps only, also when one fails", async () => {
    const options = { ddlLockTimeoutMs: 321 }
    await applyMigration(instance(), {}, table, options)
    expect(wait()).toBe(1234)
    await expect(applyMigration(instance(), {}, table, options)).rejects.toBeInstanceOf(
      MigrationStepError,
    )
    expect(seen).toEqual([321, 321])
    expect(wait()).toBe(1234)
  })

  it("lock: false leaves a busy database to the driver's own error", async () => {
    other.exec("BEGIN IMMEDIATE")
    const error = await applyMigration(instance(), {}, table, {
      lock: false,
      ddlLockTimeoutMs: 100,
    }).catch((e: unknown) => e)
    expect(error).not.toBeInstanceOf(MigrationLockTimeoutError)
    expect(error).toMatchObject({ kind: "timeout", nativeCode: "SQLITE_BUSY" })
    expect(wait()).toBe(1234)
  })
})

describe("the `migrate` settings of the CLI", () => {
  const unused = (): Driver => {
    throw new Error("the pooled driver was opened")
  }
  const config = (migrate: CliConfig["migrate"]): CliConfig => ({
    dialect: "sqlite",
    driver: unused,
    schema: () => defineSchema({ tables: table }),
    migrate: { driver: watched, ...migrate },
  })
  const run = (cfg: CliConfig, flags: Record<string, boolean> = {}, command = "up") =>
    migrateCommand(cfg, { flags, positional: [command] })

  beforeEach(() => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    vi.spyOn(process.stdout, "write").mockImplementation(() => true)
  })

  it("migrate.driver is the connection of up, plan and generate", async () => {
    await run(config({}), {}, "plan")
    await generateCommand(config({}), { flags: {}, positional: [] })
    expect(tables()).toEqual([])
    await run(config({}))
    expect(tables()).toEqual([{ name: "lks" }])
    await expect(run({ ...config({}), migrate: undefined })).rejects.toThrow(
      "the pooled driver was opened",
    )
  })

  it("lockTimeoutMs and ddlLockTimeoutMs reach the run", async () => {
    other.exec("BEGIN IMMEDIATE")
    await expect(run(config({ lockTimeoutMs: 100 }))).rejects.toThrow("within 100 ms")
    other.exec("ROLLBACK")
    await run(config({ ddlLockTimeoutMs: 321 }))
    expect(seen).toEqual([321])
  })

  it("--no-lock wins over the config, and --lock turns the advisory lock back on", async () => {
    const acquire = vi.fn()
    const lock = { acquire, release: vi.fn() }
    other.exec("BEGIN IMMEDIATE")
    mine.exec("PRAGMA busy_timeout = 50")
    const unlocked = run(config({ lockTimeoutMs: 100 }), { lock: false })
    await expect(unlocked).rejects.toMatchObject({ code: "SQLITE_BUSY" })
    await expect(run(config({ lock }), { lock: false })).rejects.toMatchObject({
      code: "SQLITE_BUSY",
    })
    expect(acquire).not.toHaveBeenCalled()
    const relocked = run(config({ lock: false, lockTimeoutMs: 100 }), { lock: true })
    await expect(relocked).rejects.toThrow("within 100 ms")
  })

  it("a lock of your own is held while the database is read and changed, and released after a failure", async () => {
    const events: string[] = []
    const lock = {
      acquire: () => void events.push(`acquire ${tables().length}`),
      release: () => void events.push(`release ${tables().length}`),
    }
    await run(config({ lock }))
    expect(events).toEqual(["acquire 0", "release 1"])

    mine.exec("CREATE TABLE extra (id integer)")
    await expect(run(config({ lock }))).rejects.toThrow("--allow-destructive")
    expect(events.slice(2)).toEqual(["acquire 2", "release 2"])
  })
})
