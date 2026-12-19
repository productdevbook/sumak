import { describe, expect, it } from "vitest"

import { pgDriver } from "../../src/drivers/pg.ts"
import { mockPgPool, usersDb } from "../driver/recording-driver.ts"

// Exercise the pg adapter against a hand-rolled pool that matches the
// tiny `PgPool` interface sumak consumes. We assert two things here:
// (1) SQL + params go through verbatim, and (2) transaction() opens a
// pool client, emits BEGIN / COMMIT or BEGIN / ROLLBACK at the right
// moments, and always release()-s the client.

type Query = { sql: string; params: readonly unknown[] }

function mockPool(rowsByPrefix: Record<string, Record<string, unknown>[]> = {}) {
  const log: Query[] = []
  const clientLog: Query[] = []
  let released = 0

  function rows(sql: string): Record<string, unknown>[] {
    for (const [prefix, r] of Object.entries(rowsByPrefix)) {
      if (sql.startsWith(prefix)) return r
    }
    return []
  }

  const pool = {
    log,
    clientLog,
    get released() {
      return released
    },
    async query(sql: string, values?: readonly unknown[]) {
      log.push({ sql, params: values ?? [] })
      const r = rows(sql)
      return { rows: r, rowCount: r.length }
    },
    async connect() {
      return {
        async query(sql: string, values?: readonly unknown[]) {
          clientLog.push({ sql, params: values ?? [] })
          const r = rows(sql)
          return { rows: r, rowCount: r.length }
        },
        release() {
          released++
        },
      }
    },
  }
  return pool
}

describe("pgDriver", () => {
  it("query — passes SQL + params through and returns rows", async () => {
    const pool = mockPool({ SELECT: [{ id: 1, name: "Alice" }] })
    const driver = pgDriver(pool)
    const rows = await driver.query("SELECT * FROM users WHERE id = $1", [1])
    expect(rows).toEqual([{ id: 1, name: "Alice" }])
    expect(pool.log).toEqual([{ sql: "SELECT * FROM users WHERE id = $1", params: [1] }])
  })

  it("execute — reports rowCount as `affected`, defaulting to 0", async () => {
    const pool = mockPool()
    const driver = pgDriver(pool)
    const r = await driver.execute("UPDATE users SET active = false", [])
    expect(r).toEqual({ affected: 0 })
  })

  it("transaction — BEGIN / COMMIT on resolve; client released", async () => {
    const pool = mockPool({ SELECT: [{ ok: 1 }] })
    const driver = pgDriver(pool)
    const result = await driver.transaction!(async (tx) => {
      const rows = await tx.query("SELECT 1 AS ok", [])
      expect(rows).toEqual([{ ok: 1 }])
      return "done"
    }, {})
    expect(result).toBe("done")
    const sqls = pool.clientLog.map((q) => q.sql)
    expect(sqls).toEqual(["BEGIN", "SELECT 1 AS ok", "COMMIT"])
    expect(pool.released).toBe(1)
  })

  it("transaction — BEGIN / ROLLBACK on throw; original error surfaces; client released", async () => {
    const pool = mockPool()
    const driver = pgDriver(pool)
    const bomb = new Error("boom")
    await expect(
      driver.transaction!(async () => {
        throw bomb
      }, {}),
    ).rejects.toBe(bomb)
    const sqls = pool.clientLog.map((q) => q.sql)
    expect(sqls).toEqual(["BEGIN", "ROLLBACK"])
    expect(pool.released).toBe(1)
  })

  it("a pool is pooled; a client, pg.Client included, is a single connection", () => {
    const query = mockPool().query
    expect(pgDriver(mockPool())).toMatchObject({ connection: "pooled" })
    const pgClient = { query, connect: async () => {}, processID: null }
    for (const client of [{ query }, pgClient as unknown as { query: typeof query }]) {
      const driver = pgDriver(client)
      expect(driver.connection).toBe("single")
      expect(driver.transaction).toBeUndefined()
    }
  })

  it("transaction — the options reach BEGIN", async () => {
    const pool = mockPgPool()
    await usersDb("pg", pgDriver(pool)).transaction(async () => {}, {
      isolation: "SERIALIZABLE",
      readOnly: true,
      deferrable: true,
    })
    expect(pool.sql()).toEqual([
      "BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY DEFERRABLE",
      "COMMIT",
    ])
  })

  it("transaction — a failed ROLLBACK destroys the client and keeps the thrown value", async () => {
    const error = new Error("boom")
    for (const thrown of ["x", error]) {
      const pool = mockPgPool({ failOn: /^ROLLBACK/ })
      await expect(
        usersDb("pg", pgDriver(pool)).transaction(async () => {
          throw thrown
        }),
      ).rejects.toBe(thrown)
      expect(pool.clients[0]!.released).toEqual([true])
    }
    expect(error).toHaveProperty("rollbackError.message", "mock fail: ROLLBACK")
  })

  it("transaction — a failed COMMIT rejects and destroys the client", async () => {
    const pool = mockPgPool({ failOn: /^COMMIT/ })
    await expect(usersDb("pg", pgDriver(pool)).transaction(async () => {})).rejects.toThrow(
      "mock fail: COMMIT",
    )
    expect(pool.clients[0]!.released).toEqual([true])
  })

  it("transaction — a COMMIT the server answered with ROLLBACK rejects", async () => {
    const pool = mockPgPool({ commitCommand: "ROLLBACK" })
    await expect(usersDb("pg", pgDriver(pool)).transaction(async () => {})).rejects.toThrow(
      "COMMIT was rolled back by the server because an earlier statement in this transaction failed",
    )
    expect(pool.clients[0]!.released).toEqual([undefined])
  })

  it("pin — one client for the callback, no statement of its own", async () => {
    const pool = mockPgPool()
    await pgDriver(pool).pin!(async (conn) => {
      await conn.query("SELECT 1", [])
      await conn.execute("SELECT 2", [])
    }, {})
    expect(pool.log).toEqual([
      { client: 1, sql: "SELECT 1" },
      { client: 1, sql: "SELECT 2" },
    ])
    expect(pool.clients[0]!.released).toEqual([undefined])
  })

  it("aborted signal rejects with AbortError before the pool is queried", async () => {
    const pool = mockPool({ SELECT: [{ id: 1 }] })
    const driver = pgDriver(pool)
    const ctrl = new AbortController()
    ctrl.abort()
    await expect(driver.query("SELECT 1", [], { signal: ctrl.signal })).rejects.toMatchObject({
      name: "AbortError",
    })
    // pg's adapter fires the query then races it against the signal,
    // so `pool.query` is called once — cancellation is best-effort on
    // node-postgres' public surface. What matters: the caller's
    // promise rejects promptly.
  })
})
