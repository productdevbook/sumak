import type { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import { sql } from "../../src/query/sql.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { liveSqliteDialect } from "../helpers/live-server.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
) => BetterSqlite3Database & {
  close(): void
  exec(sql: string): void
  prepare(sql: string): { all(): unknown[] }
}

let pg: PGlite

beforeAll(async () => {
  pg = await sharedPglite()
})

afterAll(async () => {
  await pg?.close()
})

describe("backfill — populated tables", () => {
  it("fills existing rows on postgres and ends NOT NULL", async () => {
    const before = { mb_t: { id: serial().primaryKey() } }
    const after = { mb_t: { id: serial().primaryKey(), b: text().notNull() } }
    const db = sumak({
      dialect: pgDialect(),
      driver: pgliteDriver(pg),
      schema: defineSchema({ tables: {} }),
    })
    await applyMigration(db, {}, before)
    await pg.exec("INSERT INTO mb_t DEFAULT VALUES; INSERT INTO mb_t DEFAULT VALUES")

    await applyMigration(db, before, after, { backfill: { "mb_t.b": sql`'x'` } })

    const rows = await pg.query("SELECT b FROM mb_t ORDER BY id")
    expect(rows.rows).toEqual([{ b: "x" }, { b: "x" }])
    const nullable = await pg.query(
      "SELECT is_nullable FROM information_schema.columns WHERE table_name = 'mb_t' AND column_name = 'b'",
    )
    expect(nullable.rows).toEqual([{ is_nullable: "NO" }])
  })

  it("fills existing rows on sqlite", async () => {
    const sqlite = new Database(":memory:")
    try {
      const before = { t: { id: serial().primaryKey() } }
      const after = { t: { id: serial().primaryKey(), b: text().notNull() } }
      const db = sumak({
        dialect: liveSqliteDialect(),
        driver: betterSqlite3Driver(sqlite),
        schema: defineSchema({ tables: {} }),
      })
      await applyMigration(db, {}, before)
      sqlite.exec("INSERT INTO t DEFAULT VALUES")
      await applyMigration(db, before, after, { backfill: { "t.b": sql`'x'` } })
      expect(sqlite.prepare("SELECT b FROM t").all()).toEqual([{ b: "x" }])
    } finally {
      sqlite.close()
    }
  })
})
