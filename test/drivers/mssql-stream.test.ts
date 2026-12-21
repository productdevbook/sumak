import { describe, expect, it } from "vitest"

import { AbortError } from "../../src/driver/types.ts"
import { mssqlDriver } from "../../src/drivers/mssql.ts"
import { tick, usersDb } from "../driver/recording-driver.ts"

const total = 1000

function mockPool(opts: { fail?: string; hold?: boolean } = {}) {
  const log: string[] = []
  const requests: Request[] = []

  class Request {
    stream = false
    sent = 0
    paused = false
    cancelled = 0
    settled = false
    readonly #listeners: Record<string, ((value: unknown) => void)[]> = {}
    input() {
      return this
    }
    on(event: string, listener: (value: unknown) => void) {
      ;(this.#listeners[event] ??= []).push(listener)
      return this
    }
    #emit(event: string, value: unknown) {
      for (const listener of this.#listeners[event] ?? []) listener(value)
    }
    pause() {
      this.paused = true
    }
    resume() {
      this.paused = false
    }
    cancel() {
      this.cancelled++
    }
    async query(sql: string) {
      log.push(sql)
      if (!this.stream) return { recordset: [], rowsAffected: [1] }
      while (this.sent < total && this.cancelled === 0) {
        await Promise.resolve()
        if (this.paused || opts.hold) {
          await tick(0)
          continue
        }
        if (opts.fail && this.sent === 5) {
          this.#emit("error", new Error(opts.fail))
          break
        }
        this.#emit("row", { id: ++this.sent })
      }
      if (this.cancelled > 0) this.#emit("error", new Error("Canceled."))
      this.settled = true
      return { rowsAffected: [] }
    }
  }
  const request = () => {
    const made = new Request()
    requests.push(made)
    return made
  }
  const pool = {
    request,
    transaction: () => ({
      begin: async () => void log.push("BEGIN"),
      commit: async () => void log.push("COMMIT"),
      rollback: async () => void log.push("ROLLBACK"),
      request,
    }),
  }
  return { pool, log, requests }
}

const open = (mock: ReturnType<typeof mockPool>) => usersDb("mssql", mssqlDriver(mock.pool))

describe("mssqlDriver streams", () => {
  it("yields every row, pausing the request while the consumer is behind", async () => {
    const mock = mockPool()
    let seen = 0
    for await (const row of open(mock).selectFrom("users").select("id").stream({ batchSize: 10 })) {
      expect(row.id).toBe(++seen)
      expect(mock.requests[0]!.sent - seen).toBeLessThan(20)
    }
    expect(seen).toBe(total)
    expect(mock.requests).toHaveLength(1)
    expect(mock.requests[0]!.cancelled).toBe(0)
  })

  it("a break cancels the request and waits until it is over", async () => {
    const mock = mockPool()
    await open(mock).transaction(async (trx) => {
      for await (const _ of trx.selectFrom("users").select("id").stream({ batchSize: 10 })) break
      expect(mock.requests[0]).toMatchObject({ cancelled: 1, settled: true })
      await trx.deleteFrom("users").allRows().exec()
    })
    expect(mock.log).toEqual(["BEGIN", "SELECT [id] FROM [users]", "DELETE FROM [users]", "COMMIT"])
  })

  it("an error of the server rejects the iteration after the rows before it", async () => {
    const mock = mockPool({ fail: "Divide by zero" })
    let seen = 0
    const read = async () => {
      for await (const _ of open(mock).selectFrom("users").select("id").stream()) seen++
    }
    await expect(read()).rejects.toMatchObject({
      name: "DbError",
      cause: { message: "Divide by zero" },
    })
    expect(seen).toBe(5)
  })

  it("a signal cancels the request and rejects at once", async () => {
    const mock = mockPool({ hold: true })
    const controller = new AbortController()
    const rows = open(mock).selectFrom("users").select("id").stream({ signal: controller.signal })
    const first = rows[Symbol.asyncIterator]().next()
    await tick()
    controller.abort()
    await expect(first).rejects.toBeInstanceOf(AbortError)
    expect(mock.requests[0]!.cancelled).toBe(1)
  })

  it("with init, a signal does not wait for a server that never answers", async () => {
    class Request {
      input() {
        return this
      }
      on() {
        return this
      }
      cancel() {}
      query(sql: string) {
        return sql.startsWith("SET")
          ? Promise.resolve({ rowsAffected: [] })
          : new Promise<never>(() => {})
      }
    }
    const pool = {
      request: () => new Request(),
      transaction: () => ({}),
      acquire: async () => ({}),
      release() {},
    }
    const db = usersDb(
      "mssql",
      mssqlDriver(pool as never, { init: (connection) => connection.request().query("SET x") }),
    )
    const controller = new AbortController()
    const rows = db.selectFrom("users").select("id").stream({ signal: controller.signal })
    const first = rows[Symbol.asyncIterator]().next()
    await tick()
    controller.abort()
    await expect(first).rejects.toBeInstanceOf(AbortError)
  })
})
