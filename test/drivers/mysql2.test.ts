import { describe, expect, it } from "vitest"

import { mysql2Driver } from "../../src/drivers/mysql2.ts"
import { ResultDecodeError } from "../../src/errors.ts"
import { usersDb } from "../driver/recording-driver.ts"

// mysql2's promise pool returns `[rowsOrOkPacket, fields]`. The adapter
// has to discriminate: rows come back as an array, OK packets come
// back as an object with `affectedRows`. Both paths are covered here.

type Query = { sql: string; params: readonly unknown[] }

function mockPool(opts: {
  rowsByPrefix?: Record<string, Record<string, unknown>[]>
  okByPrefix?: Record<string, { affectedRows: number }>
  failOn?: RegExp
}) {
  const log: Query[] = []
  const connLog: Query[] = []
  let released = 0
  let destroyed = 0

  function result(sql: string): Record<string, unknown>[] | { affectedRows: number } {
    for (const [prefix, r] of Object.entries(opts.rowsByPrefix ?? {})) {
      if (sql.startsWith(prefix)) return r
    }
    for (const [prefix, r] of Object.entries(opts.okByPrefix ?? {})) {
      if (sql.startsWith(prefix)) return r
    }
    return { affectedRows: 0 }
  }

  const pool = {
    log,
    connLog,
    get released() {
      return released
    },
    get destroyed() {
      return destroyed
    },
    async query(
      sent: string | { sql: string; values?: readonly unknown[] },
      values?: readonly unknown[],
    ): Promise<[Record<string, unknown>[] | { affectedRows: number }, unknown]> {
      const sql = typeof sent === "string" ? sent : sent.sql
      log.push({ sql, params: (typeof sent === "string" ? values : sent.values) ?? [] })
      return [result(sql), []]
    },
    async getConnection() {
      return {
        async query(
          sent: string | { sql: string; values?: readonly unknown[] },
          values?: readonly unknown[],
        ): Promise<[Record<string, unknown>[] | { affectedRows: number }, unknown]> {
          const sql = typeof sent === "string" ? sent : sent.sql
          connLog.push({ sql, params: (typeof sent === "string" ? values : sent.values) ?? [] })
          if (opts.failOn?.test(sql)) throw new Error(`mock fail: ${sql}`)
          return [result(sql), []]
        },
        release() {
          released++
        },
        destroy() {
          destroyed++
        },
      }
    },
  }
  return pool
}

describe("mysql2Driver", () => {
  it("query — returns row array verbatim", async () => {
    const pool = mockPool({ rowsByPrefix: { SELECT: [{ id: 1 }, { id: 2 }] } })
    const driver = mysql2Driver(pool)
    const rows = await driver.query("SELECT * FROM users", [])
    expect(rows).toEqual([{ id: 1 }, { id: 2 }])
  })

  it("query — returns [] when the driver hands back an OK packet", async () => {
    const pool = mockPool({ okByPrefix: { DELETE: { affectedRows: 3 } } })
    const driver = mysql2Driver(pool)
    const rows = await driver.query("DELETE FROM tmp", [])
    expect(rows).toEqual([])
  })

  it("execute — reads affectedRows from the OK packet", async () => {
    const pool = mockPool({ okByPrefix: { UPDATE: { affectedRows: 5 } } })
    const driver = mysql2Driver(pool)
    const r = await driver.execute("UPDATE users SET ...", [])
    expect(r).toEqual({ affected: 5 })
  })

  it("execute — fallback affected=rows.length when the driver returns an array", async () => {
    const pool = mockPool({ rowsByPrefix: { INSERT: [{ id: 1 }, { id: 2 }] } })
    const driver = mysql2Driver(pool)
    const r = await driver.execute("INSERT ... RETURNING id", [])
    expect(r).toEqual({ affected: 2 })
  })

  it("sends bytes as a Buffer: mysql2 3.16 spreads a plain Uint8Array over the list", async () => {
    const pool = mockPool({})
    const driver = mysql2Driver(pool)
    const bytes = new Uint8Array([9, 1, 2]).subarray(1)
    await driver.execute("INSERT INTO files VALUES (?, ?)", [1, bytes])
    await driver.query("SELECT * FROM files WHERE raw = ?", [bytes])
    const sent = pool.log.flatMap((q) => q.params).filter((value) => value !== 1) as Uint8Array[]
    expect(sent.map((value) => value.constructor.name)).toEqual(["Buffer", "Buffer"])
    expect(sent.map((value) => [...value])).toEqual([
      [1, 2],
      [1, 2],
    ])
  })

  it("transaction — START TRANSACTION / COMMIT on one connection, which is released", async () => {
    const pool = mockPool({ rowsByPrefix: { SELECT: [{ ok: 1 }] } })
    const result = await mysql2Driver(pool).transaction!(async (tx) => {
      expect(await tx.query("SELECT 1 AS ok", [])).toEqual([{ ok: 1 }])
      return 42
    }, {})
    expect(result).toBe(42)
    expect(pool.connLog.map((q) => q.sql)).toEqual([
      "START TRANSACTION",
      "SELECT 1 AS ok",
      "COMMIT",
    ])
    expect(pool.log).toEqual([])
    expect(pool.released).toBe(1)
  })

  it("transaction — the options are sent on the same connection", async () => {
    const pool = mockPool({})
    await usersDb("mysql", mysql2Driver(pool)).transaction(async () => {}, {
      isolation: "SERIALIZABLE",
      readOnly: true,
      consistentSnapshot: true,
    })
    expect(pool.connLog.map((q) => q.sql)).toEqual([
      "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE",
      "START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY",
      "COMMIT",
    ])
  })

  it("transaction — rollback on throw", async () => {
    const pool = mockPool({})
    await expect(
      mysql2Driver(pool).transaction!(async () => {
        throw new Error("boom")
      }, {}),
    ).rejects.toThrow("boom")
    expect(pool.connLog.map((q) => q.sql)).toEqual(["START TRANSACTION", "ROLLBACK"])
    expect(pool.released).toBe(1)
  })

  it.each([/^ROLLBACK/, /^COMMIT/])(
    "transaction — %s failing destroys the connection",
    async (failOn) => {
      const pool = mockPool({ failOn })
      await expect(
        mysql2Driver(pool).transaction!(async () => {
          if (failOn.test("ROLLBACK")) throw "x"
        }, {}),
      ).rejects.toEqual(failOn.test("ROLLBACK") ? "x" : new Error("mock fail: COMMIT"))
      expect([pool.released, pool.destroyed]).toEqual([0, 1])
    },
  )

  it("pin — one connection, released afterwards; a bare connection is single", async () => {
    const pool = mockPool({})
    await mysql2Driver(pool).pin!(async (conn) => {
      await conn.execute("SELECT GET_LOCK('a', -1)", [])
      await conn.execute("SELECT RELEASE_LOCK('a')", [])
    }, {})
    expect(pool.connLog).toHaveLength(2)
    expect(pool.released).toBe(1)
    expect(mysql2Driver({ query: pool.query })).toMatchObject({ connection: "single" })
  })
})

describe("mysql2Driver — JSON sent as text", () => {
  it("text that is not JSON throws a ResultDecodeError without the text", async () => {
    const driver = mysql2Driver({
      query: async () => [[{ doc: "s3ntinel-value" }], [{ name: "doc", columnType: 252 }]],
    })
    const error = await driver
      .query("SELECT doc FROM t", [], { hints: { json: ["doc"] } })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ResultDecodeError)
    expect(error).toMatchObject({ codec: "json", column: "doc" })
    expect((error as Error).cause).toBeUndefined()
    expect((error as Error).stack).not.toContain("s3ntinel")
  })
})
