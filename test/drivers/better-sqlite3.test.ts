import { describe, expect, it } from "vitest"

import { AbortError } from "../../src/driver/types.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { QueryTimeoutError, UnsupportedDriverFeatureError } from "../../src/errors.ts"
import { tick, usersDb } from "../driver/recording-driver.ts"

// better-sqlite3 is synchronous; the adapter wraps that into the Driver
// Promise interface. We mock just the slice of the Database class we
// use: `prepare(sql)` returning a Statement with `.all()` / `.run()`,
// plus `.exec(sql)` for DDL / TCL.

function mockDb(opts: {
  rowsByPrefix?: Record<string, Record<string, unknown>[]>
  runByPrefix?: Record<string, { changes: number; lastInsertRowid: number }>
  failOn?: RegExp
}) {
  const log: { sql: string; method: "all" | "run" | "exec"; params: unknown[] }[] = []

  return {
    log,
    prepare(sql: string) {
      return {
        all(...params: unknown[]) {
          log.push({ sql, method: "all", params })
          for (const [prefix, rows] of Object.entries(opts.rowsByPrefix ?? {})) {
            if (sql.startsWith(prefix)) return rows
          }
          return []
        },
        run(...params: unknown[]) {
          log.push({ sql, method: "run", params })
          if (opts.failOn?.test(sql)) throw new Error(`mock fail: ${sql}`)
          for (const [prefix, r] of Object.entries(opts.runByPrefix ?? {})) {
            if (sql.startsWith(prefix)) return r
          }
          return { changes: 0, lastInsertRowid: 0 }
        },
        *iterate(...params: unknown[]) {
          log.push({ sql, method: "all", params })
          for (const [prefix, rows] of Object.entries(opts.rowsByPrefix ?? {})) {
            if (sql.startsWith(prefix)) {
              for (const r of rows) yield r
              return
            }
          }
        },
      }
    },
    exec(sql: string) {
      log.push({ sql, method: "exec", params: [] })
    },
  }
}

describe("betterSqlite3Driver", () => {
  it("query — wraps .all() synchronously and returns rows", async () => {
    const db = mockDb({ rowsByPrefix: { SELECT: [{ id: 1, name: "Alice" }] } })
    const driver = betterSqlite3Driver(db)
    const rows = await driver.query("SELECT * FROM users", [])
    expect(rows).toEqual([{ id: 1, name: "Alice" }])
  })

  it("execute — reports `changes` as `affected`", async () => {
    const db = mockDb({ runByPrefix: { UPDATE: { changes: 7, lastInsertRowid: 0 } } })
    const driver = betterSqlite3Driver(db)
    const r = await driver.execute("UPDATE users SET ...", [])
    expect(r).toEqual({ affected: 7 })
  })

  it.each([
    [{}, "BEGIN IMMEDIATE"],
    [{ locking: "DEFERRED" }, "BEGIN DEFERRED"],
  ] as const)("transaction — %o begins with %s", async (options, begin) => {
    const db = mockDb({})
    const result = await usersDb("sqlite", betterSqlite3Driver(db)).transaction(async (trx) => {
      await trx.selectFrom("users").select("id").many()
      return "yes"
    }, options)
    expect(result).toBe("yes")
    expect(db.log.map((e) => e.sql)).toEqual([
      "PRAGMA foreign_keys = ON",
      begin,
      'SELECT "id" FROM "users"',
      "COMMIT",
    ])
  })

  it("transaction — ROLLBACK on throw", async () => {
    const db = mockDb({})
    await expect(
      usersDb("sqlite", betterSqlite3Driver(db)).transaction(async () => {
        throw new Error("boom")
      }),
    ).rejects.toThrow("boom")
    expect(db.log.map((e) => e.sql)).toEqual([
      "PRAGMA foreign_keys = ON",
      "BEGIN IMMEDIATE",
      "ROLLBACK",
    ])
  })

  it("transaction — a failed ROLLBACK keeps the thrown error", async () => {
    const db = mockDb({ failOn: /^ROLLBACK/ })
    const thrown = new Error("boom")
    await expect(
      usersDb("sqlite", betterSqlite3Driver(db)).transaction(async () => {
        throw thrown
      }),
    ).rejects.toBe(thrown)
    expect(thrown).toMatchObject({ rollbackError: { cause: { message: "mock fail: ROLLBACK" } } })
  })

  it("a signal takes effect between statements and between rows", async () => {
    const db = mockDb({ rowsByPrefix: { SELECT: [{ id: 1 }, { id: 2 }, { id: 3 }] } })
    const users = usersDb("sqlite", betterSqlite3Driver(db))
    const query = users.selectFrom("users").select("id")
    const sent = () => db.log.slice(1).map((e) => e.sql)

    await expect(query.many({ signal: AbortSignal.abort() })).rejects.toBeInstanceOf(AbortError)
    expect(sent()).toEqual([])

    const reading = new AbortController()
    const seen: number[] = []
    const read = async () => {
      for await (const row of query.stream({ signal: reading.signal })) {
        seen.push(row.id)
        reading.abort()
      }
    }
    await expect(read()).rejects.toBeInstanceOf(AbortError)
    expect(seen).toEqual([1])

    const open = new AbortController()
    const run = users.transaction(
      async (trx) => {
        await trx.selectFrom("users").select("id").many()
        open.abort()
        await trx.selectFrom("users").select("id").many()
      },
      { signal: open.signal },
    )
    await expect(run).rejects.toBeInstanceOf(AbortError)
    await tick()
    const select = 'SELECT "id" FROM "users"'
    expect(sent()).toEqual([select, "BEGIN IMMEDIATE", select, "ROLLBACK"])
  })

  it("timeoutMs is refused on a statement and rolls a transaction back", async () => {
    const db = mockDb({})
    const users = usersDb("sqlite", betterSqlite3Driver(db))
    await expect(
      users.selectFrom("users").select("id").many({ timeoutMs: 20 }),
    ).rejects.toBeInstanceOf(UnsupportedDriverFeatureError)
    await expect(
      users.transaction(() => new Promise(() => {}), { timeoutMs: 20 }),
    ).rejects.toBeInstanceOf(QueryTimeoutError)
    await tick()
    expect(db.log.slice(1).map((e) => e.sql)).toEqual(["BEGIN IMMEDIATE", "ROLLBACK"])
  })

  it("stream — delegates to prepare().iterate() and yields row by row", async () => {
    const db = mockDb({
      rowsByPrefix: { SELECT: [{ id: 1 }, { id: 2 }, { id: 3 }] },
    })
    const driver = betterSqlite3Driver(db)
    const seen: unknown[] = []
    for await (const row of driver.stream!("SELECT * FROM t", [])) {
      seen.push(row)
    }
    expect(seen).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }])
  })
})
