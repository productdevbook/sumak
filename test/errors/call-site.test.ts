import { afterEach, describe, expect, it, vi } from "vitest"

import { AbortError } from "../../src/driver/types.ts"
import { DbError, QueryTimeoutError } from "../../src/errors.ts"
import { usersDb } from "../driver/recording-driver.ts"
import { mockDriver } from "../helpers/driver.ts"
import { clientError, failingDb, rejection } from "../helpers/errors.ts"

type Db = ReturnType<typeof failingDb>
const cause = clientError("no", { code: "42P01" })
const query = { sql: "SELECT 1", params: [] }
const users = (db: Db) => db.selectFrom("users").select("id")

const failures: [string, (db: Db) => Promise<unknown>, string][] = [
  [
    "many",
    async function namedCaller(db) {
      return await users(db).many()
    },
    'SELECT "id" FROM "users"',
  ],
  [
    "one",
    async function namedCaller(db) {
      return await users(db).one()
    },
    'SELECT "id" FROM "users" LIMIT $1',
  ],
  [
    "first",
    async function namedCaller(db) {
      return await users(db).first()
    },
    'SELECT "id" FROM "users" LIMIT $1',
  ],
  [
    "exec",
    async function namedCaller(db) {
      return await db.deleteFrom("users").allRows().exec()
    },
    'DELETE FROM "users"',
  ],
  [
    "insertMany exec",
    async function namedCaller(db) {
      return await db.insertMany("users", [{ name: "Ada" }]).exec()
    },
    'INSERT INTO "users" ("name") VALUES ($1)',
  ],
  [
    "insertMany many",
    async function namedCaller(db) {
      return await db
        .insertMany("users", [{ name: "Ada" }])
        .returning("id")
        .many()
    },
    'INSERT INTO "users" ("name") VALUES ($1) RETURNING "id"',
  ],
  [
    "stream",
    async function namedCaller(db) {
      for await (const row of users(db).stream()) return row
      return undefined
    },
    'SELECT "id" FROM "users"',
  ],
  [
    "compiled many",
    async function namedCaller(db) {
      return await users(db).toCompiled<{}>().many({})
    },
    'SELECT "id" FROM "users"',
  ],
  [
    "executeCompiled",
    async function namedCaller(db) {
      return await db.executeCompiled(query)
    },
    "SELECT 1",
  ],
  [
    "executeCompiledNoRows",
    async function namedCaller(db) {
      return await db.executeCompiledNoRows(query)
    },
    "SELECT 1",
  ],
  [
    "transaction",
    async function namedCaller(db) {
      return await db.transaction(async () => {})
    },
    "BEGIN",
  ],
]

afterEach(() => {
  vi.restoreAllMocks()
})

describe("a failed statement", () => {
  it.each(failures)(
    "%s: is a DbError with its sql and the caller's frames",
    async (_name, run, sql) => {
      const error = await rejection(run(failingDb("pg", cause)))
      expect(error).toBeInstanceOf(DbError)
      expect(error).toMatchObject({ sql, cause })
      const [own, caller, ...more] = (error as DbError).stack!.split("\n    at caller\n")
      expect(own).toContain("database error (code 42P01)")
      expect(caller).toMatch(/^\s+at .*namedCaller/m)
      expect(caller).toContain("call-site.test")
      expect(more).toEqual([])
    },
  )

  it("has its frames once when it passes through a transaction", async () => {
    const driver = mockDriver("pg", {
      connection: "single",
      async query(): Promise<never> {
        throw cause
      },
      execute: async () => ({ affected: 0 }),
    })
    const db = usersDb("pg", driver)
    const error = await rejection(
      db.transaction(async (trx) => {
        await trx.transaction((sp) => sp.selectFrom("users").select("id").many())
      }),
    )
    expect((error as DbError).stack!.split("    at caller\n")).toHaveLength(2)
  })

  it("a COMMIT or a pinned connection that fails is one too", async () => {
    const commit = usersDb(
      "pg",
      mockDriver("pg", {
        connection: "single",
        query: async () => [],
        async execute(sql) {
          if (sql === "COMMIT") throw cause
          return { affected: 0 }
        },
      }),
    )
    const first = await rejection(commit.transaction(async () => {}))
    expect(first).toBeInstanceOf(DbError)
    expect(first).toMatchObject({ sql: "COMMIT", cause })

    const refused = clientError("connect ECONNREFUSED", { code: "ECONNREFUSED" })
    const pinned = usersDb(
      "pg",
      mockDriver("pg", {
        connection: "pooled",
        query: async () => [],
        execute: async () => ({ affected: 0 }),
        pin: () => Promise.reject(refused),
      }),
    )
    const second = await rejection(pinned.connection(async () => {}))
    expect(second).toBeInstanceOf(DbError)
    expect(second).toMatchObject({ kind: "connection", sql: "", cause: refused })
  })

  it("what the callback throws stays its own", async () => {
    const db = usersDb(
      "pg",
      mockDriver("pg", {
        connection: "single",
        query: async () => [],
        execute: async () => ({ affected: 0 }),
      }),
    )
    const mine = new Error("mine")
    const fail = async (): Promise<never> => {
      throw mine
    }
    expect(await rejection(db.transaction(fail))).toBe(mine)
    expect(await rejection(db.connection(fail))).toBe(mine)
  })
})

describe("errors: { callSite }", () => {
  it("captures by default", async () => {
    const capture = vi.spyOn(Error, "captureStackTrace")
    await rejection(users(failingDb("pg", cause)).many())
    expect(capture.mock.calls.filter(([target]) => !(target instanceof Error))).toHaveLength(1)
  })

  it("takes no stack for a statement that succeeds", async () => {
    const db = usersDb(
      "pg",
      mockDriver("pg", {
        connection: "single",
        query: async () => [{ id: 1 }],
        execute: async () => ({ affected: 1 }),
      }),
    )
    const capture = vi.spyOn(Error, "captureStackTrace")
    await db.selectFrom("users").select("id").many()
    await db.selectFrom("users").select("id").one()
    await db.deleteFrom("users").allRows().exec()
    await db.executeCompiled(query)
    expect(capture).not.toHaveBeenCalled()
  })

  it("names the function that awaits, not one that only returns the promise", async () => {
    const db = failingDb("pg", cause)
    async function passesOn() {
      return users(db).many()
    }
    async function awaits() {
      return await users(db).many()
    }
    async function outerCaller(run: () => Promise<unknown>) {
      return await run()
    }
    const passed = await rejection(outerCaller(passesOn))
    const awaited = await rejection(outerCaller(awaits))
    expect((passed as DbError).stack!.split("    at caller\n")[1]).toContain("outerCaller")
    const frames = (awaited as DbError).stack!.split("    at caller\n")[1]!
    expect(frames).toMatch(/awaits[^]*outerCaller/)
  })

  it("has the frame of the callback of a transaction", async () => {
    const db = usersDb(
      "pg",
      mockDriver("pg", {
        connection: "single",
        query: () => new Promise((_resolve, reject) => setTimeout(() => reject(cause), 1)),
        execute: async () => ({ affected: 0 }),
      }),
    )
    const error = await rejection(
      db.transaction(async function inTransaction(trx) {
        return await trx.selectFrom("users").select("id").many()
      }),
    )
    expect((error as DbError).stack!.split("    at caller\n")[1]).toContain("inTransaction")
  })

  it("has the caller's frames when the client fails long after the call", async () => {
    const db = usersDb(
      "pg",
      mockDriver("pg", {
        connection: "pooled",
        query: () => new Promise((_resolve, reject) => setTimeout(() => reject(cause), 5)),
        execute: async () => ({ affected: 0 }),
      }),
    )
    async function lateCaller() {
      return await db.selectFrom("users").select("id").many()
    }
    const error = await rejection(lateCaller())
    expect((error as DbError).stack!.split("    at caller\n")[1]).toContain("lateCaller")
  })

  it.each(failures)("%s: false captures nothing", async (_name, run) => {
    const db = failingDb("pg", cause, { callSite: false })
    const capture = vi.spyOn(Error, "captureStackTrace")
    const error = await rejection(run(db))
    expect(capture.mock.calls.filter(([target]) => !(target instanceof Error))).toEqual([])
    expect(error).toBeInstanceOf(DbError)
    expect((error as DbError).stack).not.toContain("at caller")
  })
})

describe("AbortError and QueryTimeoutError", () => {
  const waiting = () =>
    usersDb(
      "pg",
      mockDriver("pg", {
        connection: "single",
        query: (_sql, _params, options) =>
          new Promise<never>((_resolve, reject) => {
            const signal = options!.signal!
            if (signal.aborted) reject(cause)
            else signal.addEventListener("abort", () => reject(cause))
          }),
        execute: async () => ({ affected: 0 }),
      }),
    )

  it("are not wrapped", async () => {
    const controller = new AbortController()
    const aborted = rejection(
      waiting().selectFrom("users").select("id").many({ signal: controller.signal }),
    )
    controller.abort()
    expect(await aborted).toBeInstanceOf(AbortError)
    const late = await rejection(waiting().selectFrom("users").select("id").many({ timeoutMs: 5 }))
    expect(late).toBeInstanceOf(QueryTimeoutError)
    expect(late).toMatchObject({ cause })
  })
})
