import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import {
  dateDiff,
  highlight,
  left,
  random,
  right,
  textRank,
  textSearch,
  trunc,
} from "../../src/query/functions.ts"
import { integer, real, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

type Raw = BetterSqlite3Database & { close(): void; exec(sql: string): void }

const Database = (await import("better-sqlite3" as any)).default as new (path: string) => Raw

const schema = defineSchema({
  tables: {
    docs: { title: text().notNull(), body: text().notNull() },
    names: { id: integer().primaryKey(), name: text().notNull(), x: real(), at: text().notNull() },
  },
})

let raw: Raw
const connect = () => sumak({ dialect: sqliteDialect(), schema, driver: betterSqlite3Driver(raw) })

beforeEach(() => {
  raw = new Database(":memory:")
  raw.exec(`
    CREATE VIRTUAL TABLE docs USING fts5(title, body);
    INSERT INTO docs VALUES ('one', 'the quick fox'), ('two', 'fox and fox and fox'), ('three', 'a dog');
    INSERT INTO docs VALUES ('four', 'a cat'), ('five', 'a bird'), ('six', 'a fish');
    CREATE TABLE names (id INTEGER PRIMARY KEY, name TEXT NOT NULL, x REAL, at TEXT NOT NULL);
    INSERT INTO names VALUES (1, 'b', 1.9, '2024-12-31 23:59:59'), (2, 'A', -1.9, '2024-02-29'), (3, 'a', NULL, '2025-01-01');
  `)
})

afterEach(() => {
  raw.close()
})

describe("expression functions on better-sqlite3", () => {
  it("textRank is larger for the better match, and highlight marks it", async () => {
    const rows = await connect()
      .selectFrom("docs")
      .select(({ docs }) => {
        const search = textSearch([docs.body], "fox")
        return {
          title: docs.title,
          rank: textRank(search),
          h: highlight(search, { column: 1, start: "<b>", stop: "</b>" }),
        }
      })
      .where(({ docs }) => textSearch([docs.body], "fox"))
      .orderBy(({ docs }) => textRank(textSearch([docs.body], "fox")).desc())
      .many()
    expect(rows.map(({ title, h }) => ({ title, h }))).toEqual([
      { title: "two", h: "<b>fox</b> and <b>fox</b> and <b>fox</b>" },
      { title: "one", h: "the quick <b>fox</b>" },
    ])
    expect(rows[0]!.rank).toBeGreaterThan(rows[1]!.rank)
  })

  it("left, right, trunc, dateDiff and random", async () => {
    const rows = await connect()
      .selectFrom("names")
      .select(({ names }) => ({
        l: left(names.at, 4),
        r: right(names.at, 2),
        none: right(names.at, 0),
        t: trunc(names.x),
        day: dateDiff("day", names.at, "2025-01-01"),
        month: dateDiff("month", "2025-01-01", names.at),
        rnd: random(),
      }))
      .orderBy("id")
      .many()
    const rnd = expect.any(Number)
    expect(rows).toEqual([
      { l: "2024", r: "59", none: "", t: 1, day: 1, month: -1, rnd },
      { l: "2024", r: "29", none: "", t: -1, day: 307, month: -11, rnd },
      { l: "2025", r: "01", none: "", t: null, day: 0, month: 0, rnd },
    ])
    for (const row of rows) {
      expect(row.rnd).toBeGreaterThanOrEqual(0)
      expect(row.rnd).toBeLessThan(1)
    }
  })

  it('collate("NOCASE") compares without case', async () => {
    const rows = await connect()
      .selectFrom("names")
      .select("id")
      .where(({ names }) => names.name.collate("NOCASE").eq("a"))
      .orderBy("id")
      .many()
    expect(rows).toEqual([{ id: 2 }, { id: 3 }])
  })
})
