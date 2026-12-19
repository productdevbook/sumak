import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { migrateCommand } from "../../src/cli/commands/migrate.ts"
import type { SumakConfig } from "../../src/cli/config.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { integer } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
) => BetterSqlite3Database & {
  close(): void
  exec(sql: string): void
  prepare(sql: string): { all(): unknown[] }
}

let db: BetterSqlite3Database & {
  close(): void
  exec(sql: string): void
  prepare(sql: string): { all(): unknown[] }
}
let statements: string[]

beforeEach(() => {
  db = new Database(":memory:")
  statements = []
  const exec = db.exec.bind(db)
  vi.spyOn(db, "exec").mockImplementation((sql: string) => {
    statements.push(sql)
    return exec(sql)
  })
  vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write)
})

afterEach(() => {
  vi.restoreAllMocks()
  db.close()
})

const config: SumakConfig = {
  dialect: "sqlite",
  driver: () => betterSqlite3Driver(db),
  schema: () => defineSchema({ tables: { t: { id: integer().primaryKey() } } }),
}

const run = (sub: "up" | "plan", flags: Record<string, string | boolean>) =>
  migrateCommand(config, { flags, positional: [sub] })

const begins = (): number => statements.filter((s) => /^BEGIN/i.test(s)).length

// Reading the live schema opens its own transaction, so the migration's is the BEGIN beyond a plan's.
const migrationBegins = async (flags: Record<string, string | boolean>): Promise<number> => {
  await run("plan", {})
  const read = begins()
  statements.length = 0
  await run("up", flags)
  return begins() - read
}

describe("sumak migrate --transaction", () => {
  it("wraps the migration by default on a transactional dialect", async () => {
    expect(await migrationBegins({})).toBe(1)
  })

  it("--transaction wraps it", async () => {
    expect(await migrationBegins({ transaction: true })).toBe(1)
  })

  it("--no-transaction runs without a transaction of its own", async () => {
    expect(await migrationBegins({ transaction: false })).toBe(0)
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 't'").all()).toHaveLength(1)
  })
})
