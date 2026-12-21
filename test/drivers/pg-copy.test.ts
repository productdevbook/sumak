import { describe, expect, it } from "vitest"

import { AbortError } from "../../src/driver/types.ts"
import type { PgCopyStream } from "../../src/drivers/pg.ts"
import { pgDriver } from "../../src/drivers/pg.ts"
import { DbError } from "../../src/errors.ts"
import { tick, usersDb } from "../driver/recording-driver.ts"

/** Behaves as `pg-copy-streams` does: a refused load reports with `error`, never with `finish`. */
function mockCopy(opts: { failAt?: number; slow?: boolean; failAtEnd?: boolean } = {}) {
  const log: string[] = []
  const written: string[] = []
  const pending: (() => void)[] = []
  const released: unknown[] = []
  let destroyed: Error | undefined

  const from = (sql: string): PgCopyStream => {
    const errors: ((e: Error) => void)[] = []
    const finishes: (() => void)[] = []
    const fail = (e: Error) => queueMicrotask(() => errors.forEach((f) => f(e)))
    return {
      get rowCount() {
        return written.join("").split("\n").length - 1
      },
      write(chunk, callback) {
        if (destroyed) throw new Error("written after destroy")
        written.push(chunk)
        if (opts.failAt === written.length) fail(new Error("bad row"))
        else if (opts.slow) pending.push(callback)
        else callback()
      },
      end() {
        log.push("end")
        if (opts.failAtEnd) fail(new Error("deferred check"))
        else queueMicrotask(() => finishes.forEach((f) => f()))
      },
      destroy(error) {
        destroyed = error
        log.push("fail")
        fail(new Error("COPY from stdin failed"))
      },
      on(event: string, listener: (e: Error) => void) {
        if (event === "error") errors.push(listener)
        else finishes.push(listener as () => void)
      },
      sql,
    } as PgCopyStream & { sql: string }
  }
  const query = (q: unknown): any => {
    log.push(typeof q === "string" ? q : (q as { sql: string }).sql)
    return Promise.resolve({ rows: [], rowCount: 0, command: q as string })
  }
  const pool = {
    query,
    async connect() {
      return { query, processID: 7, release: (e?: unknown) => released.push(e) }
    },
  }
  return {
    log,
    written,
    pending,
    released,
    db: usersDb("pg", pgDriver(pool as never, { copyFrom: from })),
    get destroyed() {
      return destroyed
    },
  }
}

const COPY = 'COPY "users" ("name") FROM STDIN'

async function* people(count: number, pulled: number[] = []) {
  for (let i = 0; i < count; i++) {
    pulled.push(i)
    yield { name: `n${i}` }
  }
}

describe("pgDriver(pool, { copyFrom })", () => {
  it("writes the rows on a connection of the pool and gives it back", async () => {
    const mock = mockCopy()
    expect(await mock.db.copyInto("users", people(250))).toEqual({ rows: 250, method: "copy" })
    expect(mock.log).toEqual([COPY, "end"])
    expect(mock.written.map((chunk) => chunk.split("\n").length - 1)).toEqual([100, 100, 50])
    expect(mock.written[2]!.endsWith("n248\nn249\n")).toBe(true)
    expect(mock.released).toEqual([undefined])
  })

  it("pulls no more rows while a chunk waits to be written", async () => {
    const mock = mockCopy({ slow: true })
    const pulled: number[] = []
    const done = mock.db.copyInto("users", people(300, pulled))
    await tick()
    expect(mock.written).toHaveLength(1)
    expect(pulled).toHaveLength(100)
    mock.pending.shift()!()
    await tick()
    expect(pulled).toHaveLength(200)
    while (mock.pending.length > 0) {
      mock.pending.shift()!()
      await tick()
    }
    expect(await done).toEqual({ rows: 300, method: "copy" })
  })

  it("gives the load up when the source throws, whose error comes back", async () => {
    const mock = mockCopy()
    const broken = new Error("file is gone")
    const source = async function* () {
      yield* people(150)
      throw broken
    }
    await expect(mock.db.copyInto("users", source())).rejects.toBe(broken)
    expect(mock.log).toEqual([COPY, "fail"])
    expect(mock.destroyed).toBe(broken)
    expect(mock.released).toHaveLength(1)
  })

  it.each([{ failAt: 1 }, { failAtEnd: true }])(
    "rejects with the server's error (%j)",
    async (o) => {
      const mock = mockCopy(o)
      let closed = false
      const source = async function* () {
        try {
          yield* people(150)
        } finally {
          closed = true
        }
      }
      const error = await mock.db.copyInto("users", source()).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(DbError)
      expect(error).toMatchObject({ sql: COPY })
      expect(mock.log).not.toContain("fail")
      expect(closed).toBe(true)
      expect(mock.released).toHaveLength(1)
    },
  )

  it("stops at a signal, also while the source is silent", async () => {
    const mock = mockCopy()
    const controller = new AbortController()
    const source = async function* () {
      yield* people(100)
      await new Promise(() => {})
      yield { name: "never" }
    }
    const done = mock.db.copyInto("users", source(), { signal: controller.signal })
    await tick()
    controller.abort()
    await expect(done).rejects.toBeInstanceOf(AbortError)
    expect(mock.log).toEqual([COPY, "fail"])
  })

  it("is one savepoint in a transaction", async () => {
    const mock = mockCopy()
    await mock.db.transaction((trx) => trx.copyInto("users", people(1)))
    expect(mock.log).toEqual([
      "BEGIN",
      'SAVEPOINT "sumak_sp_1"',
      COPY,
      "end",
      'RELEASE SAVEPOINT "sumak_sp_1"',
      "COMMIT",
    ])
  })
})
