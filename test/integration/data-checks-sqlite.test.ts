import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { MigrationWouldFailError } from "../../src/migrate/data-checks.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import type { MigrationOptions } from "../../src/migrate/runner.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"
import { liveSqliteDialect } from "../helpers/live-server.ts"

type Raw = BetterSqlite3Database & { close(): void; exec(sql: string): void }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (path: string) => Raw

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tables = Record<string, any>

let raw: Raw
let executed: string[]

beforeEach(() => {
  raw = new Database(":memory:")
  raw.exec("CREATE TABLE t (id integer PRIMARY KEY NOT NULL, a text, b text)")
  raw.exec("INSERT INTO t VALUES (1, NULL, 'x'), (2, NULL, 'x'), (3, 'v', 'y')")
  executed = []
})

afterEach(() => {
  raw.close()
})

const id = integer().primaryKey()
const before = { t: { id, a: text(), b: text() } }

const push = (after: Tables, opts: MigrationOptions = {}) => {
  const inner = betterSqlite3Driver(raw)
  const db = sumak({
    dialect: liveSqliteDialect(),
    schema: defineSchema({ tables: {} }),
    driver: {
      ...inner,
      execute(text, params, options) {
        executed.push(text)
        return inner.execute(text, params, options)
      },
    },
  })
  return applyMigration(db, before, after, opts)
}

const refused = async (after: Tables, opts: MigrationOptions = {}) => {
  const error = await push(after, opts).catch((e: unknown) => e)
  expect(error).toBeInstanceOf(MigrationWouldFailError)
  expect(executed).toEqual([])
  return error as MigrationWouldFailError
}

describe("rows that do not allow the plan on SQLite", () => {
  it("a NULL under NOT NULL", async () => {
    expect(await refused({ t: { id, a: text().notNull(), b: text() } })).toMatchObject({
      reason: "null",
      table: "t",
      columns: ["a"],
      count: 2,
    })
  })

  it("duplicates under a unique constraint and a unique index", async () => {
    expect(await refused({ t: { id, a: text(), b: text().unique() } })).toMatchObject({
      reason: "duplicate",
      columns: ["b"],
      count: 1,
    })
    const indexed = (columns: string[]) => ({
      t: defineTable("t", before.t, {
        indexes: [{ name: "t_ix", columns, unique: true }],
      } as never),
    })
    expect((await refused(indexed(["b"]))).count).toBe(1)
    await push(indexed(["a", "b"]))
  })

  it("lets NULLs repeat under a unique constraint", async () => {
    expect((await push({ t: { id, a: text().unique(), b: text() } })).applied).toBeGreaterThan(0)
  })

  it("lets a backfilled column through", async () => {
    await push({ t: { ...before.t, c: text().notNull() } }, { backfill: { "t.c": sql`'x'` } })
    expect(await betterSqlite3Driver(raw).query("SELECT DISTINCT c FROM t", [])).toEqual([
      { c: "x" },
    ])
  })
})
