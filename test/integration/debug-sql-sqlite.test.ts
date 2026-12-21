import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { val } from "../../src/query/expression.ts"
import { sql } from "../../src/query/sql.ts"
import { boolean, integer, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { blob, now } from "../../src/sqlite.ts"
import { sumak } from "../../src/sumak.ts"
import { liveSqliteDialect } from "../helpers/live-server.ts"

type Raw = BetterSqlite3Database & { close(): void; exec(sql: string): void }
const Database = (await import("better-sqlite3" as any)).default as new (path: string) => Raw

const schema = defineSchema({
  tables: {
    items: {
      id: integer().primaryKey(),
      name: text().notNull(),
      active: boolean(),
      at: timestamp(),
      payload: blob(),
    },
  },
})
const at = new Date("2026-03-04T05:06:07.089Z")
const row = {
  name: "O'Br\\ien ? $1",
  active: true,
  at,
  payload: new Uint8Array([0, 10, 255]),
}

let raw: Raw
const make = () => sumak({ dialect: liveSqliteDialect(), schema, driver: betterSqlite3Driver(raw) })
let db: ReturnType<typeof make>
const read = (text: string) =>
  (raw.prepare(text) as unknown as { all(): Record<string, unknown>[] }).all()

beforeEach(() => {
  raw = new Database(":memory:")
  raw.exec(
    "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, active INTEGER, at TEXT, payload BLOB)",
  )
  db = make()
})
afterEach(() => raw.close())

describe("debug SQL on SQLite", () => {
  it("writes the same row as the parameterised statement", async () => {
    await db
      .insertInto("items")
      .values({ id: 1, ...row })
      .exec()
    raw.exec(
      db
        .insertInto("items")
        .values({ id: 2, ...row })
        .toDebugSQL(),
    )
    const [bound, inline] = read("SELECT *, typeof(active) t FROM items ORDER BY id")
    expect({ ...inline, id: 1 }).toEqual(bound)
  })

  it("selects the rows the parameterised statement selects", async () => {
    await db
      .insertInto("items")
      .values([
        { id: 1, ...row },
        { ...row, id: 2, name: "other" },
      ])
      .exec()
    const q = db
      .selectFrom("items")
      .select("id", "name")
      .where(({ items }) => items.name.eq(row.name))
      .where(({ items }) => items.active.eq(true))
      .where(({ items }) => items.at.eq(at))
      .where(({ items }) => sql<boolean>`${items.payload} = ${row.payload}`)
    const rows = await q.many()
    expect(rows).toEqual([{ id: 1, name: row.name }])
    expect(read(q.toDebugSQL())).toEqual(rows)
  })

  it("runs a SELECT with no FROM and pretty SQL", async () => {
    const got = await db.select(() => ({ now: now(), one: val(1), s: val("x") })).one()
    expect(got).toMatchObject({ one: 1, s: "x" })
    expect(got.now).toBeDefined()
    const a = db.select(() => ({ n: val(1) }))
    const union = a.union(db.select(() => ({ n: val(2) }))).unionAll(a.union(a))
    expect(read(union.toDebugSQL())).toEqual([{ n: 1 }, { n: 2 }, { n: 1 }])
    const pretty = union.toSQL({ pretty: true })
    const statement = raw.prepare(pretty.sql) as unknown as { all(...p: unknown[]): unknown[] }
    expect(statement.all(...pretty.params)).toEqual([{ n: 1 }, { n: 2 }, { n: 1 }])
  })
})
