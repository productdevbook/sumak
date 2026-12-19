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
  readonly inTransaction: boolean
}

let db: BetterSqlite3Database & {
  close(): void
  exec(sql: string): void
  readonly inTransaction: boolean
}
let createdInTransaction: boolean[]

beforeEach(() => {
  db = new Database(":memory:")
  createdInTransaction = []
  const prepare = db.prepare.bind(db)
  vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
    if (sql.startsWith('CREATE TABLE "t"')) createdInTransaction.push(db.inTransaction)
    return prepare(sql)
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

const tables = () => db.prepare("SELECT name FROM sqlite_master WHERE name = 't'").all([])

describe("sumak migrate --transaction", () => {
  it.each<Record<string, boolean>>([{}, { transaction: true }, { lock: false }])(
    "creates the table inside a transaction with %o",
    async (flags) => {
      await up(flags)
      expect(createdInTransaction).toEqual([true])
      expect(db.inTransaction).toBe(false)
      expect(tables()).toHaveLength(1)
    },
  )

  it("--no-transaction --no-lock creates it outside a transaction", async () => {
    await up({ transaction: false, lock: false })
    expect(createdInTransaction).toEqual([false])
    expect(tables()).toHaveLength(1)
  })

  it("--no-transaction alone is refused on sqlite before anything runs", async () => {
    await expect(up({ transaction: false })).rejects.toThrow("Pass --no-lock / lock: false")
    expect(createdInTransaction).toEqual([])
    expect(tables()).toEqual([])
  })
})
