import { readFileSync } from "node:fs"

import { neon, neonConfig } from "@neondatabase/serverless"
import { afterEach, describe, expect, it } from "vitest"

import { AbortError } from "../../src/driver/types.ts"
import { neonHttpDriver } from "../../src/drivers/neon-http.ts"
import {
  ConnectionNotSupportedError,
  DbError,
  InvalidConfigError,
  QueryTimeoutError,
  UnsupportedDriverFeatureError,
} from "../../src/errors.ts"
import { tick, usersDb } from "../driver/recording-driver.ts"

interface Sent {
  readonly url: string
  readonly method: string
  readonly headers: Record<string, string>
  readonly body: unknown
  readonly signal: AbortSignal | undefined
}

interface NeonOptions {
  arrayMode?: boolean
  fullResults?: boolean
  isolationLevel?: "Serializable"
}

const { version } = JSON.parse(
  readFileSync("node_modules/@neondatabase/serverless/package.json", "utf8"),
) as { version: string }
const [major, minor] = version.split(".").map(Number) as [number, number]
/** From 1.2.0 on a query reads the connection string; before, `neon()` itself did. */
const readsLate = major > 1 || minor >= 2

const TEXT = 25
const INT4 = 23
const result = (
  command: string,
  rowCount: number | null,
  columns: Record<string, number> = {},
  rows: (string | null)[][] = [],
) => ({
  command,
  rowCount,
  fields: Object.entries(columns).map(([name, dataTypeID]) => ({ name, dataTypeID })),
  rows,
})
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status })

const unreadable = (): never => {
  throw new Error(
    "Database connection string provided to neon() is not a valid URL (connection string: postgresql://app:se/cret@db/app)",
  )
}

/** `neon()` with `answer` in the place of the network. */
function open(answer: () => Response | Promise<Response>, options: NeonOptions = {}) {
  const sent: Sent[] = []
  neonConfig.fetchFunction = async (url: string, init: Record<string, any>) => {
    const { method, headers, body, signal } = init
    sent.push({ url, method, headers, body: JSON.parse(body), signal })
    return answer()
  }
  const driver = neonHttpDriver(neon("postgresql://app:secret@db.example.neon.tech/app", options))
  return { sent, driver, db: usersDb("pg", driver) }
}

afterEach(() => {
  neonConfig.fetchFunction = undefined
})

const users = [
  ["1", "Ada"],
  ["2", "Bob"],
]
const COLUMNS = { id: INT4, name: TEXT }

describe("neonHttpDriver sends", () => {
  it("one request for a query, with its parameters as text", async () => {
    const { db, sent } = open(() => json(result("SELECT", 2, COLUMNS, users)))
    const rows = await db
      .selectFrom("users")
      .select("id", "name")
      .where(({ users }) => users.id.gt(0))
      .many()
    expect(rows).toEqual([
      { id: 1, name: "Ada" },
      { id: 2, name: "Bob" },
    ])
    expect(sent).toHaveLength(1)
    const [request] = sent
    expect(new URL(request!.url).protocol).toBe("https:")
    expect(request).toMatchObject({
      method: "POST",
      body: { query: 'SELECT "id", "name" FROM "users" WHERE ("id" > $1)', params: ["0"] },
      headers: { "Neon-Raw-Text-Output": "true", "Neon-Array-Mode": "true" },
      signal: undefined,
    })
    const connection = new URL(request!.headers["Neon-Connection-String"]!)
    expect(connection.host).toBe("db.example.neon.tech")
    expect(Object.keys(request!.headers).filter((name) => name.includes("Batch"))).toEqual([])
  })

  it("json, bytes, dates and arrays as PostgreSQL reads them", async () => {
    const { driver, sent } = open(() => json(result("SELECT", 0)))
    const at = new Date("2024-02-29T10:20:30.123Z")
    await driver.query("SELECT 1", ['"a"', null, true, 1.5, at, new Uint8Array([1]), ["x", null]])
    expect(sent[0]!.body).toEqual({
      query: "SELECT 1",
      params: ['"a"', null, "true", "1.5", at.toISOString(), "\\x01", '{"x",NULL}'],
    })
  })

  it("a batch as one request, with the transaction options in its headers", async () => {
    const { db, sent } = open(() =>
      json({ results: [result("INSERT", 1), result("SELECT", 1, COLUMNS, [users[0]!])] }),
    )
    const results = await db.batch(
      [db.insertInto("users").values({ name: "Ada" }), db.selectFrom("users").select("id", "name")],
      { isolation: "REPEATABLE READ", readOnly: false, deferrable: true },
    )
    expect(results).toEqual([{ affected: 1 }, [{ id: 1, name: "Ada" }]])
    expect(sent).toHaveLength(1)
    expect(sent[0]!.body).toEqual({
      queries: [
        { query: 'INSERT INTO "users" ("name") VALUES ($1)', params: ["Ada"] },
        { query: 'SELECT "id", "name" FROM "users"', params: [] },
      ],
    })
    expect(sent[0]!.headers).toMatchObject({
      "Neon-Batch-Isolation-Level": "RepeatableRead",
      "Neon-Batch-Read-Only": "false",
      "Neon-Batch-Deferrable": "true",
    })
  })

  it.each([
    ["READ UNCOMMITTED", "ReadUncommitted"],
    ["READ COMMITTED", "ReadCommitted"],
    ["SERIALIZABLE", "Serializable"],
  ] as const)("the isolation level %s as %s", async (isolation, header) => {
    const { db, sent } = open(() => json({ results: [result("SELECT", 0, COLUMNS)] }))
    await db.batch([db.selectFrom("users").select("id")], { isolation })
    expect(sent[0]!.headers["Neon-Batch-Isolation-Level"]).toBe(header)
  })

  it("no batch option that was not asked for, so those of neon() stand", async () => {
    const answer = () => json({ results: [result("SELECT", 0, COLUMNS)] })
    const plain = open(answer)
    await plain.db.batch([plain.db.selectFrom("users").select("id")])
    const batchHeaders = (sent: Sent[]) =>
      Object.entries(sent[0]!.headers).filter(([name]) => name.startsWith("Neon-Batch"))
    expect(batchHeaders(plain.sent)).toEqual([])
    const own = open(answer, { isolationLevel: "Serializable" })
    await own.db.batch([own.db.selectFrom("users").select("id")])
    expect(batchHeaders(own.sent)).toEqual([["Neon-Batch-Isolation-Level", "Serializable"]])
  })
})

describe("neonHttpDriver reads", () => {
  it("timestamp, date and interval as text, int8 and numeric with every digit", async () => {
    const columns = { at: 1114, day: 1082, span: 1186, big: 20, amount: 1700, days: 1182 }
    const row = ["2024-01-01 00:30:00", "2024-01-01", "1 day", "9007199254740993", "1.10"]
    const { driver } = open(() =>
      json(result("SELECT", 1, columns, [[...row, "{2024-01-01,NULL}"]])),
    )
    expect(await driver.query("SELECT 1", [])).toEqual([
      {
        at: row[0],
        day: row[1],
        span: row[2],
        big: row[3],
        amount: row[4],
        days: ["2024-01-01", null],
      },
    ])
  })

  it("rows as objects and results in full, whatever neon() was told", async () => {
    const { driver } = open(() => json(result("SELECT", 2, COLUMNS, users)), {
      arrayMode: true,
      fullResults: false,
    })
    expect(await driver.query("SELECT 1", [])).toEqual([
      { id: 1, name: "Ada" },
      { id: 2, name: "Bob" },
    ])
    expect(await driver.execute("UPDATE users SET name = 'x'", [])).toEqual({ affected: 2 })
  })

  it("no count as 0", async () => {
    const { driver } = open(() => json(result("CREATE", null)))
    expect(await driver.execute("CREATE TABLE t (id int)", [])).toEqual({ affected: 0 })
  })
})

describe("neonHttpDriver errors", () => {
  const failing = (db: ReturnType<typeof open>["db"]) =>
    db
      .insertInto("users")
      .values({ name: "Ada" })
      .exec()
      .catch((error: unknown) => error)

  it("a constraint keeps its code and names, in a query and in a batch", async () => {
    const refused = {
      message: 'duplicate key value violates unique constraint "users_name_key"',
      severity: "ERROR",
      code: "23505",
      detail: "Key (name)=(Ada) already exists.",
      table: "users",
      constraint: "users_name_key",
    }
    const { db } = open(() => json(refused, 400))
    const expected = {
      kind: "unique",
      nativeCode: "23505",
      constraint: "users_name_key",
      table: "users",
      columns: ["name"],
      cause: { name: "NeonDbError" },
    }
    expect(await failing(db)).toMatchObject(expected)
    const add = db.insertInto("users").values({ name: "Ada" })
    await expect(db.batch([add, add])).rejects.toMatchObject(expected)
  })

  it("a request that gets no answer is a lost connection", async () => {
    const network = (error: unknown) => () => Promise.reject(error)
    const refused = Object.assign(new Error("connect"), { code: "ECONNREFUSED" })
    const { db } = open(network(new TypeError("fetch failed", { cause: refused })))
    expect(await failing(db)).toMatchObject({ kind: "connection", nativeCode: "ECONNREFUSED" })
    const unnamed = open(network(new TypeError("fetch failed")))
    expect(await failing(unnamed.db)).toMatchObject({ kind: "connection", nativeCode: "08006" })
  })

  it("a write whose answer was lost is sent once", async () => {
    const { db, sent } = open(() => Promise.reject(new TypeError("fetch failed")))
    expect(await failing(db)).toMatchObject({ kind: "connection" })
    const add = db.insertInto("users").values({ name: "Ada" })
    await expect(db.batch([add, add])).rejects.toMatchObject({ kind: "connection" })
    expect(sent).toHaveLength(2)
  })

  it.each([
    ["rejects", async () => unreadable()],
    ["throws", () => unreadable()],
  ])("a connection string neon() cannot read is not repeated when it %s", async (_how, quoted) => {
    const db = usersDb("pg", neonHttpDriver({ query: quoted, transaction: quoted }))
    const read = db.selectFrom("users").select("id")
    const runs: (() => Promise<unknown>)[] = [() => read.many(), () => db.batch([read])]
    for (const run of runs) {
      const error = await run().catch((thrown: unknown) => thrown)
      expect(error).toBeInstanceOf(InvalidConfigError)
      const { message, stack, cause } = error as Error
      expect(`${message} ${stack} ${String(cause)}`).not.toContain("se/cret")
    }
  })

  it.runIf(!readsLate)("neon() before 1.2.0 quotes it before there is a driver", () => {
    const { sent } = open(() => json(result("SELECT", 0)))
    expect(() => neon("postgresql://app:se/cret@db/app")).toThrow("se/cret")
    expect(sent).toEqual([])
  })

  it.runIf(readsLate)("the driver hides what neon() from 1.2.0 on quotes in a query", async () => {
    const { sent } = open(() => json(result("SELECT", 0)))
    const db = usersDb("pg", neonHttpDriver(neon("postgresql://app:se/cret@db/app")))
    const read = db.selectFrom("users").select("id")
    const runs: (() => Promise<unknown>)[] = [() => read.many(), () => db.batch([read, read])]
    for (const run of runs) {
      const error = await run().catch((thrown: unknown) => thrown)
      expect(error).toBeInstanceOf(InvalidConfigError)
      expect(`${(error as Error).stack}`).not.toContain("se/cret")
    }
    expect(sent).toEqual([])
  })

  it("an answer that is not SQL's keeps the client's message as the cause", async () => {
    const { db } = open(() => new Response("too many requests", { status: 429 }))
    const error = await failing(db)
    expect(error).toBeInstanceOf(DbError)
    expect(error).toMatchObject({
      kind: "unknown",
      cause: { message: expect.stringContaining("HTTP status 429") },
    })
  })
})

describe("neonHttpDriver and a signal", () => {
  it("sends nothing once it has fired", async () => {
    const { driver, sent } = open(() => json(result("SELECT", 0)))
    const signal = AbortSignal.abort()
    const statement = { sql: "SELECT 1", params: [], returnsRows: true }
    await expect(driver.query("SELECT 1", [], { signal })).rejects.toBeInstanceOf(AbortError)
    await expect(driver.execute("SELECT 1", [], { signal })).rejects.toBeInstanceOf(AbortError)
    await expect(driver.batch!([statement], { signal })).rejects.toBeInstanceOf(AbortError)
    expect(sent).toEqual([])
  })

  it("rejects at once and ends the request, of a query and of a batch", async () => {
    const { db, sent } = open(() => new Promise<Response>(() => {}))
    const read = db.selectFrom("users").select("id")
    for (const run of [
      (signal: AbortSignal) => read.many({ signal }),
      (signal: AbortSignal) => db.batch([read], { signal }),
    ]) {
      const controller = new AbortController()
      const call = run(controller.signal).catch((error: unknown) => error)
      await tick()
      controller.abort()
      expect(await call).toBeInstanceOf(AbortError)
      expect(sent.at(-1)!.signal!.aborted).toBe(true)
    }
    expect(sent).toHaveLength(2)
  })

  it("does the same for a time limit", async () => {
    const { db, sent } = open(() => new Promise<Response>(() => {}))
    const read = db.selectFrom("users").select("id")
    await expect(read.many({ timeoutMs: 10 })).rejects.toBeInstanceOf(QueryTimeoutError)
    expect(sent[0]!.signal!.aborted).toBe(true)
  })
})

describe("neonHttpDriver refuses, and sends nothing for,", () => {
  const { db, sent } = open(() => json(result("SELECT", 0)))
  const read = db.selectFrom("users").select("id")

  it("a transaction, and names db.batch() instead", async () => {
    const refused = db.transaction(async (trx) => trx.selectFrom("users").select("id").many())
    await expect(refused).rejects.toBeInstanceOf(UnsupportedDriverFeatureError)
    await expect(refused).rejects.toThrow("transactions are not supported by neonHttpDriver")
    await expect(refused).rejects.toThrow("db.batch()")
    expect(sent).toEqual([])
  })

  it("a stream", async () => {
    const reading = async () => {
      for await (const _ of read.stream()) break
    }
    await expect(reading()).rejects.toBeInstanceOf(UnsupportedDriverFeatureError)
    expect(sent).toEqual([])
  })

  it("a connection of its own", async () => {
    const pinned = db.connection((conn) => conn.selectFrom("users").select("id").many())
    await expect(pinned).rejects.toBeInstanceOf(ConnectionNotSupportedError)
    expect(sent).toEqual([])
  })
})
