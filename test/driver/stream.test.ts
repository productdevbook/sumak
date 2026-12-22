import { describe, expect, it } from "vitest"

import { runStream } from "../../src/driver/execute.ts"
import type { RunContext } from "../../src/driver/execute.ts"
import type {
  Driver,
  DriverCallOptions,
  QueryEvent,
  StreamOptions,
} from "../../src/driver/types.ts"
import {
  ConnectionClosedError,
  InvalidArgumentError,
  InvalidQueryError,
  NoReturningError,
  UnsupportedDriverFeatureError,
} from "../../src/errors.ts"
import { echo } from "../../src/utils/quote.ts"
import { mockDriver } from "../helpers/driver.ts"
import { usersDb } from "./recording-driver.ts"

// runStream is the execute-layer helper that wraps Driver.stream and emits start/end/error events.

function driverWithStream(rows: Record<string, unknown>[]): Driver {
  return mockDriver("pg", {
    async query() {
      throw new Error("should not be called when stream() is provided")
    },
    async execute() {
      return { affected: 0 }
    },
    async *stream() {
      for (const r of rows) yield r
    },
  })
}

function driverWithoutStream(rows: Record<string, unknown>[]): Driver {
  return mockDriver("pg", {
    async query() {
      return rows
    },
    async execute() {
      return { affected: rows.length }
    },
  })
}

const query = { sql: "SELECT 1", params: [] as readonly unknown[] }
const listening = (emit: (event: QueryEvent) => void): RunContext => ({
  emit,
  engine: "pg",
  sqlComments: false,
  hidesParams: false,
  txId: undefined,
  depth: 0,
  attempt: 1,
})
const identity = <T>(rows: T[]): T[] => rows

describe("runStream", () => {
  it("yields each row from Driver.stream in order", async () => {
    const rows = [{ id: 1 }, { id: 2 }, { id: 3 }]
    const seen: Record<string, unknown>[] = []
    for await (const row of runStream(driverWithStream(rows), query, identity)) {
      seen.push(row)
    }
    expect(seen).toEqual(rows)
  })

  it("listener: start + end with rowCount = rows yielded", async () => {
    const events: QueryEvent[] = []
    const rows = [{ a: 1 }, { a: 2 }]
    for await (const _row of runStream(
      driverWithStream(rows),
      query,
      identity,
      undefined,
      listening((e) => events.push(e)),
    )) {
      // consume
      void _row
    }
    expect(events).toHaveLength(2)
    const [start, end] = events as [QueryEvent, QueryEvent]
    expect(start.phase).toBe("start")
    expect(start.id).toBe(end.id)
    expect(end.phase).toBe("end")
    if (end.phase === "end") expect(end.rowCount).toBe(2)
  })

  it("break mid-stream still emits end with the rows actually yielded", async () => {
    const events: QueryEvent[] = []
    const rows = [{ a: 1 }, { a: 2 }, { a: 3 }, { a: 4 }]
    let count = 0
    for await (const _row of runStream(
      driverWithStream(rows),
      query,
      identity,
      undefined,
      listening((e) => events.push(e)),
    )) {
      count++
      if (count === 2) break
      void _row
    }
    expect(count).toBe(2)
    const end = events.find((e) => e.phase === "end")
    expect(end).toBeDefined()
    if (end?.phase === "end") expect(end.rowCount).toBe(2)
  })
})

describe("runStream — a driver without stream()", () => {
  it("is refused at the first read; nothing is sent and no event fires", async () => {
    const events: QueryEvent[] = []
    const rows = runStream(
      driverWithoutStream([{ id: 10 }]),
      query,
      identity,
      undefined,
      listening((e) => events.push(e)),
    )[Symbol.asyncIterator]()
    const error = await rows.next().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(UnsupportedDriverFeatureError)
    expect(error).toMatchObject({
      message: "streaming is not supported by this driver",
      feature: "stream",
    })
    expect(events).toEqual([])
  })
})

describe("runStream — error propagation", () => {
  it("error event fires when the driver rejects, with the driver's error as cause", async () => {
    const events: QueryEvent[] = []
    const driver: Driver = mockDriver("pg", {
      async query() {
        return []
      },
      async execute() {
        return { affected: 0 }
      },
      stream: () => ({
        [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error("db down")) }),
      }),
    })
    await expect(async () => {
      for await (const _row of runStream(
        driver,
        query,
        identity,
        undefined,
        listening((e) => events.push(e)),
      )) {
        void _row
      }
    }).rejects.toMatchObject({ name: "DbError", cause: { message: "db down" } })
    expect(events.map((e) => e.phase)).toEqual(["start", "error"])
  })
})

function streamingDb(over: { stream?: "interleaved" | "exclusive" } = {}) {
  const log: string[] = []
  const calls: (DriverCallOptions | undefined)[] = []
  const closed: string[] = []
  const driver = mockDriver(
    "pg",
    {
      name: "mock",
      connection: "single",
      async query(sql) {
        log.push(sql)
        return [{ id: 1 }]
      },
      async execute(sql) {
        log.push(sql)
        return { affected: 1 }
      },
      async *stream(sql, _params, options) {
        log.push(sql)
        calls.push(options)
        try {
          for (let id = 1; id <= 3; id++) yield { id }
        } finally {
          closed.push(sql)
        }
      },
    },
    over,
  )
  return { db: usersDb("pg", driver), log, calls, closed }
}

const drain = async (rows: AsyncIterable<{ id: number }>): Promise<number[]> => {
  const ids: number[] = []
  for await (const row of rows) ids.push(row.id)
  return ids
}

describe(".stream({ batchSize })", () => {
  type Db = ReturnType<typeof streamingDb>["db"]
  const builders: [string, string, (db: Db, o?: StreamOptions) => AsyncIterable<{ id: number }>][] =
    [
      [
        "select",
        'SELECT "id" FROM "users"',
        (db, o) => db.selectFrom("users").select("id").stream(o),
      ],
      [
        "insert",
        'INSERT INTO "users" ("name") VALUES ($1) RETURNING "id"',
        (db, o) => db.insertInto("users").values({ name: "a" }).returning("id").stream(o),
      ],
      [
        "update",
        'UPDATE "users" SET "name" = $1 RETURNING "id"',
        (db, o) => db.update("users").set({ name: "a" }).allRows().returning("id").stream(o),
      ],
      [
        "delete",
        'DELETE FROM "users" RETURNING "id"',
        (db, o) => db.deleteFrom("users").allRows().returning("id").stream(o),
      ],
      ["raw", "SELECT 1", (db, o) => db.raw<{ id: number }>`SELECT 1`.stream(o)],
    ]

  it.each(builders)("%s hands it to the driver, 100 by default", async (_name, sql, run) => {
    const { db, log, calls } = streamingDb()
    expect(await drain(run(db))).toEqual([1, 2, 3])
    expect(await drain(run(db, { batchSize: 7, label: "x" }))).toEqual([1, 2, 3])
    expect(log).toEqual([sql, sql])
    expect(calls.map((c) => c?.batchSize)).toEqual([100, 7])
    expect(calls[1]).toMatchObject({ label: "x" })
  })

  it.each([0, -1, 1.5, Number.NaN, Infinity, "5"])("refuses %s", async (batchSize) => {
    const { db, log } = streamingDb()
    const rows = db
      .selectFrom("users")
      .select("id")
      .stream({ batchSize: batchSize as number })
    const error = await drain(rows).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(InvalidArgumentError)
    expect((error as Error).message).toBe(
      `batchSize must be a positive integer, got ${echo(batchSize)}.`,
    )
    expect(log).toEqual([])
  })

  it("needs returning() on a write", async () => {
    const { db, log } = streamingDb()
    const rows = (db.deleteFrom("users").allRows() as any).stream()
    await expect(drain(rows)).rejects.toBeInstanceOf(NoReturningError)
    expect(log).toEqual([])
  })
})

describe("a stream open on a connection that runs one statement at a time", () => {
  const MESSAGE = "a stream is open on this connection; finish or break out of it first"
  const refused = async (run: () => Promise<unknown>) => {
    const error = await run().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(InvalidQueryError)
    expect((error as Error).message).toBe(MESSAGE)
  }

  it("refuses the other statements of the transaction, which goes on", async () => {
    const { db, log, closed } = streamingDb({ stream: "exclusive" })
    await db.transaction(async (trx) => {
      const users = trx.selectFrom("users").select("id")
      for await (const _ of users.stream()) {
        await refused(() => users.many())
        await refused(() => trx.deleteFrom("users").allRows().exec())
        await refused(() => drain(users.stream()))
        await refused(() => trx.transaction(async () => {}))
        break
      }
      expect(closed).toHaveLength(1)
      await trx.deleteFrom("users").allRows().exec()
    })
    expect(log).toEqual(["BEGIN", 'SELECT "id" FROM "users"', 'DELETE FROM "users"', "COMMIT"])
  })

  it("counts the streams of a savepoint, also one it leaves open", async () => {
    const { db, log } = streamingDb({ stream: "exclusive" })
    await db.transaction(async (trx) => {
      await trx.transaction(async (inner) => {
        const rows = inner.selectFrom("users").select("id").stream()[Symbol.asyncIterator]()
        await rows.next()
        await refused(() => inner.selectFrom("users").select("id").many())
      })
      await trx.deleteFrom("users").allRows().exec()
    })
    expect(log.at(-2)).toBe('DELETE FROM "users"')
    expect(log.at(-1)).toBe("COMMIT")
  })

  it("does the same on a pinned connection", async () => {
    const { db } = streamingDb({ stream: "exclusive" })
    await db.connection(async (conn) => {
      for await (const _ of conn.selectFrom("users").select("id").stream()) {
        await refused(() => conn.selectFrom("users").select("id").many())
      }
      expect(await conn.selectFrom("users").select("id").many()).toHaveLength(1)
    })
  })

  it("is closed before the end of a transaction that ends itself", async () => {
    for (const end of ["commit", "rollback"] as const) {
      const { db, log, closed } = streamingDb({ stream: "exclusive" })
      const trx = await db.startTransaction()
      const rows = trx.selectFrom("users").select("id").stream()[Symbol.asyncIterator]()
      await rows.next()
      await refused(() => trx.savepoint("sp"))
      expect(closed).toHaveLength(0)
      await trx[end]()
      expect(closed).toHaveLength(1)
      expect(log.at(-1)).toBe(end.toUpperCase())
    }
  })

  it("ends at the next read once the database is closed", async () => {
    const { db, log, closed } = streamingDb({ stream: "exclusive" })
    const ids: number[] = []
    const run = db.transaction(async (trx) => {
      for await (const row of trx.selectFrom("users").select("id").stream()) {
        ids.push(row.id)
        await db.close()
      }
    })
    await expect(run).rejects.toBeInstanceOf(ConnectionClosedError)
    expect(ids).toEqual([1])
    expect(closed).toHaveLength(1)
    expect(log.at(-1)).toBe("ROLLBACK")
  })

  it("leaves an interleaved driver alone", async () => {
    const { db, log } = streamingDb({ stream: "interleaved" })
    await db.transaction(async (trx) => {
      for await (const _ of trx.selectFrom("users").select("id").stream()) {
        await trx.deleteFrom("users").allRows().exec()
      }
    })
    expect(log.filter((sql) => sql.startsWith("DELETE"))).toHaveLength(3)
  })
})
