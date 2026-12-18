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
) => BetterSqlite3Database & { close(): void; exec(sql: string): void }

let db: BetterSqlite3Database & { close(): void; exec(sql: string): void }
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

const up = (flags: Record<string, string | boolean>) =>
  migrateCommand(config, { flags, positional: ["up"] })

const began = (): boolean => statements.some((s) => /^BEGIN/i.test(s))

describe("sumak migrate --transaction", () => {
  it("wraps the migration by default on a transactional dialect", async () => {
    await up({})
    expect(began()).toBe(true)
  })

  it("--transaction wraps it", async () => {
    await up({ transaction: true })
    expect(began()).toBe(true)
  })

  it("--no-transaction runs without BEGIN", async () => {
    await up({ transaction: false })
    expect(began()).toBe(false)
    expect(db.exec).toHaveBeenCalled()
  })
})
