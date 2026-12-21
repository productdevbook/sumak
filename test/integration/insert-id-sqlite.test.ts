import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { liveSqliteDialect } from "../helpers/live-server.ts"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
) => BetterSqlite3Database & { close(): void }

const schema = defineSchema({
  tables: { users: { id: serial().primaryKey(), name: text().notNull().unique() } },
})

let raw: BetterSqlite3Database & { close(): void }
let db: ReturnType<typeof open>

function open(database: BetterSqlite3Database) {
  return sumak({ dialect: liveSqliteDialect(), driver: betterSqlite3Driver(database), schema })
}

beforeEach(() => {
  raw = new Database(":memory:")
  raw.exec("CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE)")
  db = open(raw)
})

afterEach(() => {
  raw.close()
})

describe("insertId on SQLite", () => {
  it("equals the rowid of the inserted row", async () => {
    await db.insertInto("users").values({ name: "a" }).exec()
    const result = await db.insertInto("users").values({ name: "b" }).exec()
    expect(result).toEqual({ affected: 1, insertId: 2 })
    const row = await db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.name.eq("b"))
      .one()
    expect(row.id).toBe(result.insertId)
  })

  it("is the last id of a multi-row insert", async () => {
    const result = await db
      .insertInto("users")
      .values([{ name: "a" }, { name: "b" }, { name: "c" }])
      .exec()
    expect(result).toEqual({ affected: 3, insertId: 3 })
  })

  it("is absent after an UPDATE and a DELETE, though SQLite's last rowid is set", async () => {
    await db.insertInto("users").values({ name: "a" }).exec()
    const updated = await db
      .update("users")
      .set({ name: "z" })
      .where(({ users }) => users.id.eq(1))
      .exec()
    expect(updated).toEqual({ affected: 1 })
    const deleted = await db
      .deleteFrom("users")
      .where(({ users }) => users.id.eq(1))
      .exec()
    expect(deleted).toEqual({ affected: 1 })
  })

  it("is absent for an ignored insert", async () => {
    await db.insertInto("users").values({ name: "a" }).exec()
    const result = await db.insertInto("users").values({ name: "a" }).orIgnore().exec()
    expect(result).toEqual({ affected: 0 })
  })

  it("is absent for an upsert that updates", async () => {
    await db.insertInto("users").values({ name: "a" }).exec()
    const result = await db
      .insertInto("users")
      .values({ name: "a" })
      .onConflict(["name"])
      .doUpdate({ name: "a" })
      .exec()
    expect(result).toEqual({ affected: 1 })
  })

  it("is a bigint above 2^53", async () => {
    raw.exec("INSERT INTO users (id, name) VALUES (9007199254740991, 'big')")
    const result = await db.insertInto("users").values({ name: "next" }).exec()
    expect(result.insertId).toBe(9007199254740992n)
  })
})
