import { describe, expect, it } from "vitest"

import type { Driver, QueryEvent } from "../../src/driver/types.ts"
import type { ErrorOptions } from "../../src/driver/wrap-error.ts"
import {
  DbError,
  InvalidArgumentError,
  NestedTransactionOptionsError,
  QueryTimeoutError,
} from "../../src/errors.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"
import { clientError, dialects, rejection } from "../helpers/errors.ts"
import { tick } from "./recording-driver.ts"

const schema = defineSchema({
  tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
})

const conflict = () => clientError("could not serialize access", { code: "40001" })
const now = () => 0

/** Each statement that matches `on` takes the next of `failures`; an empty slot lets it pass. */
function setup(
  given: {
    failures?: (Error | undefined)[]
    on?: string
    pooled?: boolean
    errors?: ErrorOptions
  } = {},
) {
  const { failures = [], on = "UPDATE", pooled = false, errors } = given
  const sent: string[] = []
  const events: QueryEvent[] = []
  const send = async (sql: string): Promise<void> => {
    sent.push(sql)
    const error = sql.startsWith(on) ? failures.shift() : undefined
    if (error) throw error
  }
  const connection = (): Driver =>
    mockDriver("pg", {
      connection: "single" as const,
      async query(sql: string) {
        await send(sql)
        return []
      },
      async execute(sql: string) {
        await send(sql)
        return { affected: 1 }
      },
    })
  const connections: Driver[] = []
  const driver: Driver = pooled
    ? mockDriver("pg", {
        ...connection(),
        connection: "pooled" as const,
        async transaction<T>(fn: (tx: Driver) => Promise<T>) {
          const conn = connection()
          connections.push(conn)
          await send("BEGIN")
          let value: T
          try {
            value = await fn(conn)
          } catch (error) {
            await send("ROLLBACK")
            throw error
          }
          await send("COMMIT")
          return value
        },
      })
    : connection()
  const db = sumak({
    dialect: dialects.pg(),
    driver,
    schema,
    onQuery: (event) => events.push(event),
    ...(errors ? { errors } : {}),
  })
  return { db, sent, events, connections }
}

type Db = ReturnType<typeof setup>["db"]
const rename = (db: Db) => db.update("users").set({ name: "b" }).allRows().exec()
const count = (sent: string[], sql: string) => sent.filter((s) => s === sql).length

describe.each([
  ["a single connection", false],
  ["Driver.transaction()", true],
])("retry through %s", (_name, pooled) => {
  it("runs the callback again until it commits", async () => {
    const { db, sent, connections } = setup({ failures: [conflict(), conflict()], pooled })
    const instances = new Set<unknown>()
    const result = await db.transaction(
      async (trx) => {
        instances.add(trx)
        await rename(trx)
        return instances.size
      },
      { retry: { attempts: 3, backoffMs: now } },
    )
    expect(result).toBe(3)
    expect(count(sent, "BEGIN")).toBe(3)
    expect(count(sent, "ROLLBACK")).toBe(2)
    expect(count(sent, "COMMIT")).toBe(1)
    if (pooled) expect(new Set(connections).size).toBe(3)
  })

  it("retries a COMMIT that failed", async () => {
    const { db, sent } = setup({ failures: [conflict()], on: "COMMIT", pooled })
    let runs = 0
    await db.transaction(async () => void runs++, { retry: { attempts: 2, backoffMs: now } })
    expect(runs).toBe(2)
    expect(count(sent, "COMMIT")).toBe(2)
  })

  it("rejects with the last error and the number of runs when none is left", async () => {
    const last = clientError("deadlock detected", { code: "40P01" })
    const { db, sent } = setup({ failures: [conflict(), conflict(), last], pooled })
    const error = await rejection(
      db.transaction(rename, { retry: { attempts: 3, backoffMs: now } }),
    )
    expect(error).toBeInstanceOf(DbError)
    expect(error).toMatchObject({ kind: "deadlock", cause: last, attempts: 3 })
    expect(count(sent, "BEGIN")).toBe(3)
  })

  it("rejects after one run for any other error", async () => {
    for (const cause of [
      clientError("dup", { code: "23505" }),
      clientError("gone", { code: "57P01" }),
      clientError("lock timeout", { code: "55P03" }),
    ]) {
      const { db, sent } = setup({ failures: [cause], pooled })
      const error = await rejection(
        db.transaction(rename, { retry: { attempts: 3, backoffMs: now } }),
      )
      expect(error).toMatchObject({ cause })
      expect((error as DbError).attempts).toBeUndefined()
      expect(count(sent, "BEGIN")).toBe(1)
    }
    const { db, sent } = setup({ pooled })
    const own = conflict()
    const error = await rejection(
      db.transaction(() => Promise.reject(own), { retry: { attempts: 3, backoffMs: now } }),
    )
    expect(error).toBe(own)
    expect(count(sent, "BEGIN")).toBe(1)
  })
})

describe("retry", () => {
  it("retries a failure the callback caught, because the transaction is over", async () => {
    const { db, sent } = setup({ failures: [conflict()] })
    await db.transaction((trx) => rename(trx).catch(() => {}), {
      retry: { attempts: 2, backoffMs: now },
    })
    expect(count(sent, "BEGIN")).toBe(2)
  })

  it("reads the client's own error with wrapDriverErrors: false", async () => {
    const causes = [conflict(), conflict()]
    const { db, sent } = setup({ failures: [...causes], errors: { wrapDriverErrors: false } })
    const error = await rejection(
      db.transaction(rename, { retry: { attempts: 2, backoffMs: now } }),
    )
    expect(error).toBe(causes[1])
    expect(error).toHaveProperty("attempts", 2)
    expect(count(sent, "BEGIN")).toBe(2)
  })

  it("asks backoffMs with the number of the run that failed", async () => {
    const { db } = setup({ failures: [conflict(), conflict()] })
    const asked: number[] = []
    const backoffMs = (n: number) => {
      asked.push(n)
      return 0
    }
    await db.transaction(rename, { retry: { attempts: 3, backoffMs } })
    expect(asked).toEqual([1, 2])
  })

  it("holds neither the lock nor a connection while it waits", async () => {
    const { db, sent } = setup({ failures: [conflict()] })
    const between: string[] = []
    const run = db.transaction(rename, { retry: { attempts: 2, backoffMs: () => 40 } })
    await tick(10)
    await db.selectFrom("users").select("id").many()
    between.push(...sent)
    await run
    expect(between.at(-1)).toMatch(/^SELECT/)
    expect(count(between, "BEGIN")).toBe(1)
    expect(count(sent, "BEGIN")).toBe(2)
  })

  it("a signal ends the wait", async () => {
    const { db, sent } = setup({ failures: [conflict()] })
    const controller = new AbortController()
    const run = rejection(
      db.transaction(rename, {
        signal: controller.signal,
        retry: { attempts: 2, backoffMs: () => 60_000 },
      }),
    )
    await tick(10)
    controller.abort("stop")
    expect(await run).toMatchObject({ name: "AbortError", cause: "stop" })
    expect(count(sent, "BEGIN")).toBe(1)
  })

  it("timeoutMs covers all runs and the waits", async () => {
    const { db, sent } = setup({ failures: Array.from({ length: 50 }, conflict) })
    const error = await rejection(
      db.transaction(rename, { timeoutMs: 60, retry: { attempts: 50, backoffMs: () => 25 } }),
    )
    expect(error).toBeInstanceOf(QueryTimeoutError)
    expect(error).toMatchObject({ scope: "transaction", timeoutMs: 60 })
    expect(count(sent, "BEGIN")).toBeLessThan(5)
  })

  it("gives each run its own id and attempt in the events", async () => {
    const { db, events } = setup({ failures: [conflict(), conflict()] })
    await db.transaction(rename, { retry: { attempts: 3, backoffMs: now } })
    const begins = events.filter((e) => e.txPhase === "begin")
    expect(begins.map((e) => e.attempt)).toEqual([1, 2, 3])
    expect(new Set(begins.map((e) => e.id)).size).toBe(3)
    for (const event of events) {
      const begin = begins.find((e) => e.id === event.txId)!
      expect(event.attempt).toBe(begin.attempt)
    }
    expect(events.filter((e) => e.operation === "UPDATE" && e.phase !== "start")).toMatchObject([
      { attempt: 1, phase: "error" },
      { attempt: 2, phase: "error" },
      { attempt: 3, phase: "end" },
    ])
  })

  it("refuses a policy that cannot work before it sends anything", async () => {
    const { db, sent } = setup()
    for (const retry of [{ attempts: 0 }, { attempts: 1.5 }, { attempts: 2, backoffMs: 5 }]) {
      const error = await rejection(db.transaction(rename, { retry: retry as never }))
      expect(error).toBeInstanceOf(InvalidArgumentError)
    }
    expect(sent).toEqual([])
  })

  it("refuses a wait that is no number and keeps the failure as its cause", async () => {
    const { db } = setup({ failures: [conflict()] })
    const error = await rejection(
      db.transaction(rename, { retry: { attempts: 2, backoffMs: () => Number.NaN } }),
    )
    expect(error).toBeInstanceOf(InvalidArgumentError)
    expect(error).toMatchObject({ cause: { kind: "serialization" } })
  })

  it("is refused on a nested transaction", async () => {
    const { db, sent } = setup()
    const error = await rejection(
      db.transaction((trx) => trx.transaction(rename, { retry: { attempts: 2 } })),
    )
    expect(error).toBeInstanceOf(NestedTransactionOptionsError)
    expect(sent).toEqual(["BEGIN", "ROLLBACK"])
  })
})
