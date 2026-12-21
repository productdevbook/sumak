import { describe, expect, it } from "vitest"

import { AbortError } from "../../src/driver/types.ts"
import type { PgDriverOptions } from "../../src/drivers/pg.ts"
import { pgDriver } from "../../src/drivers/pg.ts"
import { UnsupportedDriverFeatureError } from "../../src/errors.ts"
import { tick, usersDb } from "../driver/recording-driver.ts"

const total = 10

function mockCursors(opts: { failAt?: number; hold?: boolean } = {}) {
  const log: string[] = []
  const reads: number[] = []
  const held: { answer: () => void; fail: (e: Error) => void }[] = []
  const released: unknown[] = []
  let closes = 0

  class Cursor {
    #at = 0
    readonly text: string
    readonly values: unknown[] | undefined
    constructor(text: string, values?: unknown[]) {
      this.text = text
      this.values = values
    }
    read(n: number): Promise<Record<string, unknown>[]> {
      reads.push(n)
      if (opts.failAt === reads.length) return Promise.reject(new Error("read failed"))
      const rows = Array.from({ length: Math.min(n, total - this.#at) }, (_, i) => ({
        id: this.#at + i + 1,
      }))
      this.#at += rows.length
      if (!opts.hold) return Promise.resolve(rows)
      return new Promise((resolve, reject) => {
        held.push({ answer: () => resolve(rows), fail: reject })
      })
    }
    async close(): Promise<void> {
      closes++
    }
  }

  const query = (q: unknown): any => {
    if (q instanceof Cursor) {
      log.push(q.text)
      return q
    }
    log.push(q as string)
    return Promise.resolve({ rows: [], rowCount: 0, command: q as string })
  }
  const pool = {
    query,
    async connect() {
      return { query, processID: 7, release: (e?: unknown) => released.push(e) }
    },
  }
  return {
    pool,
    Cursor,
    log,
    reads,
    held,
    released,
    get closes() {
      return closes
    },
  }
}

const open = (mock: ReturnType<typeof mockCursors>, options: PgDriverOptions = {}) =>
  usersDb("pg", pgDriver(mock.pool as never, { cursor: mock.Cursor as never, ...options }))

describe("pgDriver(pool, { cursor })", () => {
  it("reads one batch per consumed batch and gives the connection back at the end", async () => {
    const mock = mockCursors()
    const ids: number[] = []
    for await (const row of open(mock).selectFrom("users").select("id").stream({ batchSize: 4 })) {
      ids.push(row.id)
      expect(mock.reads).toHaveLength(Math.ceil(ids.length / 4))
    }
    expect(ids).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(mock.reads).toEqual([4, 4, 4])
    expect(mock.log).toEqual(['SELECT "id" FROM "users"'])
    expect(mock.released).toEqual([undefined])
  })

  it("a break closes the cursor and gives the connection back, once each", async () => {
    const mock = mockCursors()
    for await (const _ of open(mock).selectFrom("users").select("id").stream({ batchSize: 4 })) {
      break
    }
    expect(mock.reads).toEqual([4])
    expect(mock.closes).toBe(1)
    expect(mock.released).toEqual([undefined])
  })

  it("works in a transaction, on its connection", async () => {
    const mock = mockCursors()
    await open(mock).transaction(async (trx) => {
      for await (const _ of trx.selectFrom("users").select("id").stream({ batchSize: 4 })) break
      expect(mock.closes).toBe(1)
      expect(mock.released).toEqual([])
      await trx.deleteFrom("users").allRows().exec()
    })
    expect(mock.log).toEqual(["BEGIN", 'SELECT "id" FROM "users"', 'DELETE FROM "users"', "COMMIT"])
    expect(mock.released).toEqual([undefined])
  })

  it("a failed read rejects the iteration and is not followed by a close", async () => {
    const mock = mockCursors({ failAt: 2 })
    const ids: number[] = []
    const read = async () => {
      for await (const row of open(mock).selectFrom("users").select("id").stream({ batchSize: 4 }))
        ids.push(row.id)
    }
    await expect(read()).rejects.toMatchObject({
      name: "DbError",
      cause: { message: "read failed" },
    })
    expect(ids).toHaveLength(4)
    expect(mock.closes).toBe(0)
    expect(mock.released).toHaveLength(1)
  })

  it("a signal stops the read on the server and rejects at once", async () => {
    const mock = mockCursors({ hold: true })
    const cancelled: unknown[] = []
    const db = open(mock, {
      cancelClient: () => ({
        connect: async () => {},
        async query(_sql, values) {
          cancelled.push(values[0])
          mock.held[0]!.fail(new Error("canceling statement due to user request"))
        },
        end: async () => {},
      }),
    })
    const controller = new AbortController()
    const rows = db.selectFrom("users").select("id").stream({ signal: controller.signal })
    const first = rows[Symbol.asyncIterator]().next()
    await tick()
    controller.abort()
    await expect(first).rejects.toBeInstanceOf(AbortError)
    await tick()
    expect(cancelled).toEqual([7])
    expect(mock.released).toEqual([true])
  })

  it("without a way to cancel it closes the cursor once the read has answered", async () => {
    const mock = mockCursors({ hold: true })
    const controller = new AbortController()
    const rows = open(mock).selectFrom("users").select("id").stream({ signal: controller.signal })
    const first = rows[Symbol.asyncIterator]().next()
    await tick()
    controller.abort()
    await expect(first).rejects.toBeInstanceOf(AbortError)
    expect(mock.released).toEqual([])
    mock.held[0]!.answer()
    await tick()
    expect(mock.closes).toBe(1)
    expect(mock.released).toEqual([true])
  })

  it("a signal that fires between two rows ends the iteration", async () => {
    const mock = mockCursors()
    const controller = new AbortController()
    const ids: number[] = []
    const read = async () => {
      for await (const row of open(mock)
        .selectFrom("users")
        .select("id")
        .stream({ signal: controller.signal, batchSize: 4 })) {
        ids.push(row.id)
        controller.abort()
      }
    }
    await expect(read()).rejects.toBeInstanceOf(AbortError)
    await tick()
    expect(ids).toEqual([1])
    expect(mock.closes).toBe(1)
    expect(mock.released).toHaveLength(1)
  })

  it("without the cursor a stream is refused at the first read", async () => {
    const mock = mockCursors()
    const driver = pgDriver(mock.pool as never)
    expect(driver.capabilities.stream).toBe(false)
    const rows = usersDb("pg", driver).selectFrom("users").select("id").stream()
    const error = await rows[Symbol.asyncIterator]()
      .next()
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(UnsupportedDriverFeatureError)
    expect((error as Error).message).toBe("streaming is not supported by pgDriver")
    expect(mock.log).toEqual([])
  })
})
