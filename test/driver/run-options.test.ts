import { describe, expect, it } from "vitest"

import type { DriverCallOptions, RunOptions } from "../../src/driver/types.ts"
import { InvalidArgumentError } from "../../src/errors.ts"
import { echo } from "../../src/utils/quote.ts"
import { mockDriver } from "../helpers/driver.ts"
import { usersDb } from "./recording-driver.ts"

function setup() {
  const seen: (DriverCallOptions | undefined)[] = []
  const driver = mockDriver("pg", {
    connection: "single",
    async query(_sql, _params, options) {
      seen.push(options)
      return [{ id: 1, sumak_c0: 1, sumak_total: 1, count: 1 }]
    },
    async execute(_sql, _params, options) {
      seen.push(options)
      return { affected: 1 }
    },
    async *stream(_sql, _params, options) {
      seen.push(options)
      yield { id: 1 }
    },
  })
  return { db: usersDb("pg", driver), seen }
}

type Db = ReturnType<typeof setup>["db"]
const users = (db: Db) => db.selectFrom("users").select("id")
const compiled = (db: Db) => users(db).toCompiled<{}>()
const query = { sql: "SELECT 1", params: [] }

const methods: [string, (db: Db, options: RunOptions) => Promise<unknown>][] = [
  ["many", (db, o) => users(db).many(o)],
  ["one", (db, o) => users(db).one(o)],
  ["first", (db, o) => users(db).first(o)],
  ["stream", (db, o) => users(db).stream(o)[Symbol.asyncIterator]().next()],
  ["count", (db, o) => users(db).count(o)],
  ["db.count", (db, o) => db.count("users", undefined, o)],
  [
    "page",
    (db, o) =>
      users(db)
        .cursor((t) => t.users.id, { limit: 2 })
        .page(o),
  ],
  ["insert exec", (db, o) => db.insertInto("users").values({ name: "a" }).exec(o)],
  ["insert many", (db, o) => db.insertInto("users").values({ name: "a" }).returning("id").many(o)],
  ["update exec", (db, o) => db.update("users").set({ name: "a" }).allRows().exec(o)],
  ["delete exec", (db, o) => db.deleteFrom("users").allRows().exec(o)],
  ["compiled many", (db, o) => compiled(db).many({}, o)],
  ["compiled one", (db, o) => compiled(db).one({}, o)],
  ["compiled first", (db, o) => compiled(db).first({}, o)],
  ["compiled run", (db, o) => compiled(db).run({}, o)],
  ["prepared many", (db, o) => db.prepared(compiled(db)).many({}, o)],
  ["raw many", (db, o) => db.raw`SELECT 1`.many(o)],
  ["executeCompiled", (db, o) => db.executeCompiled(query, o)],
  ["executeCompiledNoRows", (db, o) => db.executeCompiledNoRows(query, o)],
]

describe("run options", () => {
  it.each(methods)("%s hands signal and label to the driver", async (_name, run) => {
    const { db, seen } = setup()
    const { signal } = new AbortController()
    await run(db, { signal, label: "users.read" })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ label: "users.read" })
    expect(seen[0]!.signal).toBe(signal)
  })

  it.each(methods)("%s runs the clock and tells the driver the limit", async (_name, run) => {
    const { db, seen } = setup()
    await run(db, { timeoutMs: 60_000 })
    expect(seen[0]).toMatchObject({ timeoutMs: 60_000 })
    expect(seen[0]!.signal).toBeInstanceOf(AbortSignal)
  })

  it.each(methods)("%s rejects with AbortError on an aborted signal", async (_name, run) => {
    const { db } = setup()
    const reason = new Error("closed by the client")
    await expect(run(db, { signal: AbortSignal.abort(reason) })).rejects.toMatchObject({
      name: "AbortError",
      cause: reason,
    })
  })

  it("both statements of paginate() get them", async () => {
    const { db, seen } = setup()
    const options = { timeoutMs: 60_000, label: "users.list" }
    await users(db)
      .orderBy("id")
      .paginate({ page: 1, pageSize: 5, ...options })
    expect(seen).toHaveLength(2)
    for (const given of seen) expect(given).toMatchObject(options)
  })

  it("a transaction hands them to Driver.transaction()", async () => {
    const seen: unknown[] = []
    const inner = mockDriver("pg", {
      connection: "single",
      query: async () => [],
      execute: async () => ({ affected: 0 }),
    })
    const db = usersDb("pg", {
      ...inner,
      connection: "pooled",
      transaction: (fn, options) => {
        seen.push(options)
        return fn(inner)
      },
    })
    const { signal } = new AbortController()
    await db.transaction(async () => {}, { signal, label: "job", readOnly: true })
    await db.transaction(async () => {}, { timeoutMs: 60_000 })
    await db.transaction(async () => {})
    expect(seen).toEqual([
      { signal, label: "job", readOnly: true },
      { signal: expect.any(AbortSignal), timeoutMs: 60_000 },
      {},
    ])
  })

  const bad = [-1, 1.5, Number.NaN, Infinity, 2147483648, "5", null]
  it.each(methods)("%s refuses a bad timeoutMs and sends nothing", async (_name, run) => {
    for (const timeoutMs of bad) {
      const { db, seen } = setup()
      const error = await run(db, { timeoutMs: timeoutMs as number }).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(InvalidArgumentError)
      expect((error as Error).message).toBe(
        `timeoutMs must be an integer from 0 to 2147483647, got ${echo(timeoutMs)}.`,
      )
      expect(seen).toEqual([])
    }
  })

  it("a transaction refuses a bad timeoutMs and sends nothing", async () => {
    for (const timeoutMs of bad) {
      const { db, seen } = setup()
      await expect(
        db.transaction(async () => {}, { timeoutMs: timeoutMs as number }),
      ).rejects.toBeInstanceOf(InvalidArgumentError)
      expect(seen).toEqual([])
    }
  })

  it("the longest limit is accepted", async () => {
    const { db, seen } = setup()
    await users(db).many({ timeoutMs: 2147483647 })
    expect(seen).toHaveLength(1)
  })
})
