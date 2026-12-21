import { EventEmitter } from "node:events"
import { Readable } from "node:stream"

import { describe, expect, it } from "vitest"

import { AbortError } from "../../src/driver/types.ts"
import type { Mysql2DriverOptions } from "../../src/drivers/mysql2.ts"
import { mysql2Driver } from "../../src/drivers/mysql2.ts"
import { tick, usersDb } from "../driver/recording-driver.ts"

const total = 1000

/** The callback-style command and connection of mysql2, with a server that sends on `resume()`. */
class Command extends EventEmitter {
  left = total
  pushed = 0
  dropped = 0
  over = false
  #source: Readable | undefined
  #described = false
  readonly #opts: { fail?: string; stuck?: boolean }

  constructor(opts: { fail?: string; stuck?: boolean }) {
    super()
    this.#opts = opts
  }

  stream(options: { highWaterMark: number }): Readable {
    this.#source = new Readable({
      ...options,
      objectMode: true,
      read: () => this.send(),
      destroy: (error, done) => {
        queueMicrotask(() => this.send())
        done(error)
      },
    })
    return this.#source
  }

  send(): void {
    const source = this.#source!
    if (!this.#described) {
      this.#described = true
      this.emit("fields", [{ name: "id" }])
    }
    if (source.destroyed && this.#opts.stuck) return
    const { fail } = this.#opts
    while (!this.over) {
      if (fail !== undefined && this.pushed === 5) return this.end(new Error(fail))
      if (this.left === 0) {
        if (!source.destroyed) source.push(null)
        return this.end()
      }
      const id = total - --this.left
      if (source.destroyed) this.dropped++
      else {
        this.pushed++
        if (!source.push({ id })) return
      }
    }
  }

  end(error?: Error): void {
    if (this.over) return
    this.over = true
    if (error) {
      this.#source!.destroy(error)
      this.emit("error", error)
    }
    this.emit("end")
  }
}

function mockPool(opts: { fail?: string; stuck?: boolean } = {}) {
  const log: string[] = []
  const commands: Command[] = []
  const ends: string[] = []
  const core = Object.assign(new EventEmitter(), {
    query(q: { sql: string }) {
      log.push(q.sql)
      const command = new Command(opts)
      commands.push(command)
      return command
    },
    stream: { destroy: () => ends.push("socket") },
  })
  const query = async (q: string | { sql: string }) => {
    log.push(typeof q === "string" ? q : q.sql)
    return [{ affectedRows: 1 }, undefined] as [{ affectedRows: number }, unknown]
  }
  const pool = {
    pool: {},
    query,
    getConnection: async () => ({
      connection: core,
      threadId: 9,
      query,
      release: () => void ends.push("release"),
      destroy: () => void ends.push("destroy"),
    }),
  }
  return { pool, core, log, commands, ends }
}

const open = (mock: ReturnType<typeof mockPool>, options?: Mysql2DriverOptions) =>
  usersDb("mysql", mysql2Driver(mock.pool as never, options))

const killer = (mock: ReturnType<typeof mockPool>, sent: string[]): Mysql2DriverOptions => ({
  cancelConnection: () => ({
    async query(sql) {
      sent.push(sql)
      mock.commands[0]!.end(new Error("Query execution was interrupted"))
    },
    end: async () => {},
  }),
})

describe("mysql2Driver streams", () => {
  it("yields every row, holding about batchSize of them", async () => {
    const mock = mockPool()
    let seen = 0
    for await (const row of open(mock).selectFrom("users").select("id").stream({ batchSize: 10 })) {
      expect(row.id).toBe(++seen)
      expect(mock.commands[0]!.pushed - seen).toBeLessThanOrEqual(20)
    }
    expect(seen).toBe(total)
    expect(mock.ends).toEqual(["release"])
    expect(mock.core.listenerCount("error")).toBe(0)
  })

  it("outside a transaction a break destroys the connection instead of reading the rest", async () => {
    const mock = mockPool()
    for await (const _ of open(mock).selectFrom("users").select("id").stream({ batchSize: 10 })) {
      break
    }
    expect(mock.ends).toEqual(["destroy", "socket"])
  })

  it("in a transaction a break reads the rest, and the next statement runs", async () => {
    const mock = mockPool()
    await open(mock).transaction(async (trx) => {
      for await (const _ of trx.selectFrom("users").select("id").stream({ batchSize: 10 })) break
      expect(mock.commands[0]!.over).toBe(true)
      expect(mock.commands[0]!.dropped).toBeGreaterThan(900)
      await trx.deleteFrom("users").allRows().exec()
    })
    expect(mock.log).toEqual([
      "START TRANSACTION",
      "SELECT `id` FROM `users`",
      "DELETE FROM `users`",
      "COMMIT",
    ])
    expect(mock.ends).toEqual(["release"])
  })

  it("in a transaction a break sends KILL QUERY when it can", async () => {
    const mock = mockPool({ stuck: true })
    const sent: string[] = []
    await open(mock, killer(mock, sent)).transaction(async (trx) => {
      const rows = trx.selectFrom("users").select("id").stream({ batchSize: 10 })
      for await (const _ of rows) break
      await trx.deleteFrom("users").allRows().exec()
    })
    expect(sent).toEqual(["KILL QUERY 9"])
    expect(mock.log.slice(-2)).toEqual(["DELETE FROM `users`", "COMMIT"])
    expect(mock.ends).toEqual(["destroy"])
  })

  it("an error of the server rejects the iteration", async () => {
    const mock = mockPool({ fail: "Out of memory" })
    const read = async () => {
      for await (const _ of open(mock).selectFrom("users").select("id").stream()) void _
    }
    await expect(read()).rejects.toMatchObject({
      name: "DbError",
      cause: { message: "Out of memory" },
    })
    expect(mock.ends).toHaveLength(1)
  })

  it("a lost connection rejects the iteration", async () => {
    const mock = mockPool()
    const read = async () => {
      for await (const _ of open(mock).selectFrom("users").select("id").stream({ batchSize: 2 })) {
        mock.core.emit("error", new Error("Connection lost"))
      }
    }
    await expect(read()).rejects.toMatchObject({ cause: { message: "Connection lost" } })
    expect(mock.ends).toHaveLength(1)
  })

  it("a signal ends the iteration and the statement", async () => {
    const mock = mockPool()
    const controller = new AbortController()
    const read = async () => {
      const rows = open(mock)
        .selectFrom("users")
        .select("id")
        .stream({ batchSize: 2, signal: controller.signal })
      for await (const _ of rows) controller.abort()
    }
    await expect(read()).rejects.toBeInstanceOf(AbortError)
    await tick()
    expect(mock.ends).toEqual(["destroy", "socket"])
  })

  it("needs the promise API of mysql2, whose objects hold the callback ones", () => {
    const { pool } = mockPool()
    expect(mysql2Driver(pool as never).capabilities.stream).toBe("exclusive")
    const bare = mysql2Driver({ query: pool.query, getConnection: pool.getConnection } as never)
    expect(bare.capabilities.stream).toBe(false)
    expect(bare.stream).toBeUndefined()
  })
})
