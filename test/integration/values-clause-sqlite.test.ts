import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
) => BetterSqlite3Database & { close(): void; exec(sql: string): void }

let raw: BetterSqlite3Database & { close(): void; exec(sql: string): void }

beforeEach(() => {
  raw = new Database(":memory:")
  raw.exec(
    "CREATE TABLE vc (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO vc VALUES (1, 'a'), (2, 'b')",
  )
})

afterEach(() => {
  raw.close()
})

const makeDb = () =>
  sumak({
    dialect: sqliteDialect(),
    driver: betterSqlite3Driver(raw),
    schema: defineSchema({ tables: { vc: { id: integer().primaryKey(), name: text() } } }),
  })

describe("VALUES derived table against better-sqlite3", () => {
  it("SELECT ... FROM (VALUES ...) returns each row under its own names", async () => {
    const db = makeDb()
    const seed = db.values("seed", [
      { id: 1, label: "one" },
      { id: 2, label: "two" },
    ])
    expect(await db.selectFrom(seed).selectAll().many()).toEqual([
      { id: 1, label: "one" },
      { id: 2, label: "two" },
    ])
  })

  it("joins a VALUES list", async () => {
    const db = makeDb()
    const names = db.values("v", [{ id: 2, label: "two" }])
    const rows = await db
      .selectFrom("vc")
      .innerJoin(names, ({ vc, v }) => v.id.eq(vc.id))
      .select(({ vc, v }) => ({ name: vc.name, label: v.label }))
      .many()
    expect(rows).toEqual([{ name: "b", label: "two" }])
  })
})
