import { describe, expect, it } from "vitest"

import { mssqlDriver } from "../../src/drivers/mssql.ts"
import { usersDb } from "../driver/recording-driver.ts"

// The `mssql` package binds positional params via `request.input("p0",
// value)` — the adapter has to build up the request that way. The
// mock request records its bindings so the test can assert them.

interface Recorded {
  sql: string
  inputs: Record<string, unknown>
}

function mockPool(opts: {
  recordsetByPrefix?: Record<string, Record<string, unknown>[]>
  affectedByPrefix?: Record<string, number>
  failOn?: "commit" | "rollback"
}) {
  const requests: Recorded[] = []
  const txEvents: string[] = []
  let txRequestCount = 0

  function makeRequest(): {
    input: (name: string, value: unknown) => ReturnType<typeof makeRequest>
    query: (
      sql: string,
    ) => Promise<{ recordset: Record<string, unknown>[]; rowsAffected: number[] }>
  } {
    const rec: Recorded = { sql: "", inputs: {} }
    const req = {
      input(name: string, value: unknown) {
        rec.inputs[name] = value
        return req
      },
      async query(sql: string) {
        rec.sql = sql
        requests.push(rec)
        const recordset =
          Object.entries(opts.recordsetByPrefix ?? {}).find(([p]) => sql.startsWith(p))?.[1] ?? []
        const affected =
          Object.entries(opts.affectedByPrefix ?? {}).find(([p]) => sql.startsWith(p))?.[1] ?? 0
        return { recordset, rowsAffected: [affected] }
      },
    }
    return req
  }

  const pool = {
    requests,
    txEvents,
    get txRequestCount() {
      return txRequestCount
    },
    request: makeRequest,
    transaction() {
      return {
        async begin(level?: number) {
          txEvents.push(level === undefined ? "BEGIN" : `BEGIN ${level}`)
        },
        async commit() {
          txEvents.push("COMMIT")
          if (opts.failOn === "commit") throw new Error("mock fail: commit")
        },
        async rollback() {
          txEvents.push("ROLLBACK")
          if (opts.failOn === "rollback") throw new Error("mock fail: rollback")
        },
        request() {
          txRequestCount++
          return makeRequest()
        },
      }
    },
  }
  return pool
}

describe("mssqlDriver", () => {
  it("query — binds positional params as p0, p1, ... and returns recordset", async () => {
    const pool = mockPool({ recordsetByPrefix: { SELECT: [{ id: 1 }] } })
    const driver = mssqlDriver(pool)
    const rows = await driver.query("SELECT * FROM users WHERE id = @p0 AND active = @p1", [
      42,
      true,
    ])
    expect(rows).toEqual([{ id: 1 }])
    expect(pool.requests).toHaveLength(1)
    expect(pool.requests[0]!.inputs).toEqual({ p0: 42, p1: true })
  })

  it("execute — reports rowsAffected[0] as `affected`", async () => {
    const pool = mockPool({ affectedByPrefix: { UPDATE: 9 } })
    const driver = mssqlDriver(pool)
    const r = await driver.execute("UPDATE users SET x = @p0", ["y"])
    expect(r).toEqual({ affected: 9 })
  })

  it("transaction — begin/commit on resolve; per-statement request came from transaction", async () => {
    const pool = mockPool({ recordsetByPrefix: { SELECT: [{ ok: 1 }] } })
    const driver = mssqlDriver(pool)
    const result = await driver.transaction!(async (tx) => {
      await tx.query("SELECT 1 AS ok", [])
      return "done"
    }, {})
    expect(result).toBe("done")
    expect(pool.txEvents).toEqual(["BEGIN", "COMMIT"])
    expect(pool.txRequestCount).toBe(1)
  })

  it("transaction — rollback on throw", async () => {
    const pool = mockPool({})
    const driver = mssqlDriver(pool)
    await expect(
      driver.transaction!(async () => {
        throw new Error("boom")
      }, {}),
    ).rejects.toThrow("boom")
    expect(pool.txEvents).toEqual(["BEGIN", "ROLLBACK"])
  })

  it("transaction — begin() receives the isolation level, which is reset before the end", async () => {
    const pool = mockPool({})
    await usersDb("mssql", mssqlDriver(pool)).transaction(async () => {}, {
      isolation: "SERIALIZABLE",
    })
    expect(pool.txEvents).toEqual(["BEGIN 4", "COMMIT"])
    expect(pool.requests.map((r) => r.sql)).toEqual([
      "SET TRANSACTION ISOLATION LEVEL READ COMMITTED",
    ])
  })

  it("transaction — a failing commit rejects; a failing rollback keeps the thrown value", async () => {
    await expect(
      mssqlDriver(mockPool({ failOn: "commit" })).transaction!(async () => {}, {}),
    ).rejects.toThrow("mock fail: commit")
    await expect(
      mssqlDriver(mockPool({ failOn: "rollback" })).transaction!(async () => {
        throw "x"
      }, {}),
    ).rejects.toBe("x")
  })

  it("pin — every statement runs on the one acquired connection, text without params as a batch", async () => {
    const log: [string, unknown, string][] = []
    const released: unknown[] = []
    class Request {
      constructor(readonly parent: { acquire(r: unknown): Promise<unknown> }) {}
      input() {
        return this
      }
      async #run(kind: string, sql: string) {
        log.push([kind, await this.parent.acquire(this), sql])
        return { recordset: [], rowsAffected: [0] }
      }
      query(sql: string) {
        return this.#run("query", sql)
      }
      batch(sql: string) {
        return this.#run("batch", sql)
      }
    }
    let connections = 0
    const pool = {
      request: (): Request => new Request(pool),
      transaction(): never {
        throw new Error("not used")
      },
      acquire: async (_: unknown): Promise<unknown> => ({ id: ++connections }),
      release(connection: unknown) {
        released.push(connection)
      },
    }
    await usersDb("mssql", mssqlDriver(pool)).connection(async (conn) => {
      await conn.transaction(async (trx) => {
        await trx.insertInto("users").values({ name: "a" }).exec()
      })
    })
    expect(log).toEqual([
      ["batch", { id: 1 }, "BEGIN TRANSACTION"],
      ["query", { id: 1 }, "INSERT INTO [users] ([name]) VALUES (@p0)"],
      ["batch", { id: 1 }, "COMMIT TRANSACTION"],
    ])
    expect(released).toEqual([{ id: 1 }])
  })

  it("AbortSignal — calls request.cancel() when the signal fires mid-flight", async () => {
    // Build a request where the query never resolves so we can
    // deterministically observe the abort path. `.cancel()` is the
    // `mssql` package's wire-level attention — sumak wires the
    // AbortSignal directly to it.
    let resolveQuery: (v: unknown) => void = () => {}
    let cancelled = 0
    interface FakeRequest {
      input(name: string, value: unknown): FakeRequest
      query(sql: string): Promise<unknown>
      cancel(): void
    }
    const makeRequest = (): FakeRequest => {
      const req: FakeRequest = {
        input() {
          return req
        },
        query() {
          return new Promise((res) => {
            resolveQuery = res
          })
        },
        cancel() {
          cancelled++
        },
      }
      return req
    }
    const pool = {
      request: makeRequest,
      transaction() {
        // Not exercised in this test.
        throw new Error("not used")
      },
    } as unknown as Parameters<typeof mssqlDriver>[0]
    const driver = mssqlDriver(pool)
    const ctrl = new AbortController()
    const p = driver.query("SELECT 1", [], { signal: ctrl.signal })
    ctrl.abort()
    await expect(p).rejects.toMatchObject({ name: "AbortError" })
    expect(cancelled).toBe(1)
    // Leave the dangling promise resolvable so it doesn't hang the
    // event loop — mssql would hand its request an error normally.
    resolveQuery({ recordset: [], rowsAffected: [] })
  })
})
