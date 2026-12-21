import { describe, expect, it } from "vitest"

import { runStream } from "../../src/driver/execute.ts"
import type { RunContext } from "../../src/driver/execute.ts"
import type { Driver, QueryEvent } from "../../src/driver/types.ts"
import { UnsupportedDriverFeatureError } from "../../src/errors.ts"
import { mockDriver } from "../helpers/driver.ts"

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
