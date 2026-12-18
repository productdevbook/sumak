import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import { integer, json } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
) => BetterSqlite3Database & { close(): void; exec(sql: string): void }

let raw: BetterSqlite3Database & { close(): void; exec(sql: string): void }

beforeEach(() => {
  raw = new Database(":memory:")
})

afterEach(() => {
  raw.close()
})

describe("JSON object keys on better-sqlite3", () => {
  it("reads a key with a space, a star, a dot, a quote and a backslash", async () => {
    const tables = { jk_docs: { id: integer().primaryKey(), doc: json().notNull() } }
    const db = sumak({
      dialect: sqliteDialect(),
      driver: betterSqlite3Driver(raw),
      schema: defineSchema({ tables }),
    })
    await applyMigration(db, {}, tables)
    const doc = {
      "first name": "ada",
      "*": "star",
      "a.b": "dotted",
      a: { b: "nested" },
      'q"x': "quoted",
      "p\\q": "slashed",
    }
    await db
      .insertInto("jk_docs")
      .values({ id: 1, doc: JSON.stringify(doc) })
      .exec()

    const row = await db
      .selectFrom("jk_docs")
      .select(({ jk_docs }) => ({
        space: jk_docs.doc.text("first name"),
        star: jk_docs.doc.text("*"),
        dotted: jk_docs.doc.text("a.b"),
        quote: jk_docs.doc.text('q"x'),
        slash: jk_docs.doc.text("p\\q"),
      }))
      .one()
    expect(row).toEqual({
      space: "ada",
      star: "star",
      dotted: "dotted",
      quote: "quoted",
      slash: "slashed",
    })
  })
})
