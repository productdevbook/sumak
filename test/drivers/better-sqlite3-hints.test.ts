import { describe, expect, it } from "vitest"

import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"

function database(rows: Record<string, unknown>[]) {
  const calls: string[] = []
  const db: BetterSqlite3Database = {
    exec() {},
    prepare() {
      const stmt = {
        all() {
          calls.push("all")
          return rows
        },
        safeIntegers() {
          calls.push("safeIntegers")
          return stmt
        },
        run() {
          return { changes: 0, lastInsertRowid: 0 }
        },
        iterate() {
          return rows[Symbol.iterator]()
        },
      }
      return stmt
    },
  }
  return { db, calls }
}

describe("betterSqlite3Driver reads integers exactly only when the rows need it", () => {
  it("leaves safeIntegers off without the hint", async () => {
    const { db, calls } = database([{ n: 5 }])
    await betterSqlite3Driver(db).query("select 1", [])
    expect(calls).toEqual(["all"])
  })

  it("turns it on for a statement with a bigint column and hands small ones back as numbers", async () => {
    const { db, calls } = database([{ id: 1n, big: 9007199254740993n, text: "x" }])
    const rows = await betterSqlite3Driver(db).query("select 1", [], { hints: { bigint: true } })
    expect(calls).toEqual(["safeIntegers", "all"])
    expect(rows).toEqual([{ id: 1, big: 9007199254740993n, text: "x" }])
  })
})
