import { afterEach, describe, expect, it } from "vitest"

import { AbortError } from "../../src/driver/types.ts"
import type {
  BunSqlClient,
  BunSqlDriverOptions,
  BunSqlQuery,
  BunSqlQueryable,
  BunSqlReserved,
} from "../../src/drivers/bun-sql.ts"
import { bunSqlDriver } from "../../src/drivers/bun-sql.ts"
import {
  InvalidConfigError,
  QueryTimeoutError,
  TransactionRolledBackError,
  UnsupportedDriverFeatureError,
} from "../../src/errors.ts"
import { tick, usersDb } from "../driver/recording-driver.ts"

interface Mock {
  rows?: Record<string, unknown>[]
  columns?: { name: string; type: number }[]
  count?: number
  lastInsertRowid?: number | bigint | string | null
  commandOf?: (text: string) => string | null
  /** A statement it matches runs until `cancel()` stops it. */
  hold?: RegExp
  failOn?: RegExp
  refuseCopy?: boolean
}

/** Answers as `Bun.SQL` does: a query is sent when it is awaited, 0 stands for the pool itself. */
function mockSql(adapter: string | undefined, opts: Mock = {}) {
  const log: string[] = []
  const params: (readonly unknown[])[] = []
  const written: string[] = []
  const marks = new Map<number, Set<string>>()
  const idle: number[] = []
  const aborted: unknown[] = []
  let opened = 0
  let ended = false

  const answer = async (on: number, text: string, stopped: Promise<never>): Promise<any> => {
    log.push(`${on} ${text}`)
    if (opts.failOn?.test(text)) throw new Error(`refused: ${text}`)
    if (opts.hold?.test(text)) return stopped
    let rows = opts.rows ?? []
    const read = /current_setting\('([^']+)'|^SELECT @(\w+) AS mark/.exec(text)
    if (read) rows = [{ mark: marks.get(on)?.has(read[1] ?? read[2]!) ? "done" : null }]
    const mark = /set_config\('([^']+)', 'done'|^SET @(\w+) = 'done'/.exec(text)
    if (mark) marks.set(on, (marks.get(on) ?? new Set()).add(mark[1] ?? mark[2]!))
    return Object.assign([...rows], {
      count: opts.count ?? rows.length,
      command: opts.commandOf?.(text) ?? null,
      lastInsertRowid: opts.lastInsertRowid ?? null,
      columns: opts.columns ?? null,
    })
  }

  const queryable = (on: number): BunSqlQueryable => ({
    unsafe(text, values = []): BunSqlQuery {
      params.push(values)
      let stop = (_error: Error): void => {}
      const stopped = new Promise<never>((_resolve, reject) => {
        stop = reject
      })
      stopped.catch(() => {})
      let sending: Promise<any> | undefined
      return {
        // eslint-disable-next-line unicorn/no-thenable
        then: (resolve, reject) => (sending ??= answer(on, text, stopped)).then(resolve, reject),
        cancel() {
          log.push(`${on} cancel`)
          stop(new Error("canceling statement due to user request"))
        },
        writable() {
          log.push(`${on} ${text}`)
          let close = (): void => {}
          let fail = (_error: unknown): void => {}
          const closed = new Promise<void>((resolve, reject) => {
            close = resolve
            fail = reject
          })
          closed.catch(() => {})
          const writer = {
            closed,
            ready: Promise.resolve(),
            async write(chunk: string) {
              written.push(chunk)
              if (!opts.refuseCopy) return
              const refused = new Error("bad row")
              fail(refused)
              throw refused
            },
            async close() {
              const count = written.join("").split("\n").length - 1
              sending = Promise.resolve({ count, command: "COPY" })
              close()
            },
            async abort(reason: unknown) {
              aborted.push(reason)
              fail(reason)
            },
          }
          return { getWriter: () => writer }
        },
      }
    },
  })

  /** As Bun's: the callback's error comes back, unless the ROLLBACK after it failed too. */
  const begin = async (on: number, modes: string, work: (trx: BunSqlQueryable) => Promise<any>) => {
    const send = async (text: string) => await queryable(on).unsafe(text)
    await send(`BEGIN${modes === "" ? "" : ` ${modes}`}`)
    let value: unknown
    try {
      value = await work(queryable(on))
      if (Array.isArray(value)) value = await Promise.all(value)
    } catch (error) {
      await send("ROLLBACK")
      throw error
    }
    const { command } = await send("COMMIT")
    if (command === "ROLLBACK") {
      throw Object.assign(new Error("COMMIT was rolled back by the server"), {
        code: "ERR_POSTGRES_COMMIT_ROLLED_BACK",
      })
    }
    return value
  }

  const client: BunSqlClient = {
    ...queryable(0),
    options: adapter === undefined ? {} : { adapter },
    async reserve(options) {
      if (options?.signal?.aborted) throw options.signal.reason
      const on = idle.shift() ?? ++opened
      log.push(`${on} reserve`)
      const reserved: BunSqlReserved = {
        ...queryable(on),
        begin: (first: any, second?: any) =>
          second ? begin(on, first, second) : begin(on, "", first),
        async release() {
          log.push(`${on} release`)
          idle.push(on)
        },
        async close() {
          log.push(`${on} close`)
        },
      }
      return reserved
    },
    async close() {
      ended = true
    },
  }
  return {
    client,
    log,
    params,
    written,
    aborted,
    get ended() {
      return ended
    },
  }
}

const open = (adapter: "postgres" | "mysql", mock: Mock = {}, options?: BunSqlDriverOptions) => {
  const sql = mockSql(adapter, mock)
  const driver = bunSqlDriver(sql.client, options)
  const db = usersDb(adapter === "postgres" ? "pg" : "mysql", driver)
  return Object.assign(sql, { driver, db })
}
const abortSoon = async (run: (signal: AbortSignal) => Promise<unknown>) => {
  const controller = new AbortController()
  const call = run(controller.signal).catch((error: unknown) => error)
  await tick()
  controller.abort("gone")
  return call
}
const PG_SELECT = 'SELECT "id" FROM "users"'
const MYSQL_SELECT = "SELECT `id` FROM `users`"

describe("bunSqlDriver and the version of Bun", () => {
  const runtime = globalThis as { Bun?: { version: string } }
  afterEach(() => {
    delete runtime.Bun
  })

  it.each(["1.3.0", "1.4.9", "0.9.0", "1.4.99-canary.1"])("refuses %s by its number", (version) => {
    runtime.Bun = { version }
    const make = () => bunSqlDriver(mockSql("postgres").client)
    expect(make).toThrow(InvalidConfigError)
    expect(make).toThrow(`needs Bun 1.5.0 or newer, this is Bun ${version}`)
  })

  it.each(["1.5.0", "1.5.1", "1.10.0", "2.0.0", "1.6.0-canary.3"])("takes %s", (version) => {
    runtime.Bun = { version }
    expect(bunSqlDriver(mockSql("postgres").client).name).toBe("bunSqlDriver")
  })
})

describe("bunSqlDriver takes its dialect from the adapter", () => {
  it.each([
    ["postgres", "pg", "server", true],
    ["mysql", "mysql", "local", false],
    ["mariadb", "mysql", "local", false],
  ])("%s", (adapter, dialect, cancel, copy) => {
    const { capabilities } = bunSqlDriver(mockSql(adapter).client)
    expect(capabilities).toMatchObject({ dialect, cancel, copy, stream: false, settings: true })
  })

  it.each([
    ["sqlite", '"sqlite"'],
    [undefined, "undefined"],
  ])("and refuses %s", (adapter, shown) => {
    const make = () => bunSqlDriver(mockSql(adapter).client)
    expect(make).toThrow(InvalidConfigError)
    expect(make).toThrow(`this one is for ${shown}`)
  })
})

describe("bunSqlDriver values", () => {
  it("leaves the type of a PostgreSQL parameter open, as text and as JSON", async () => {
    const { driver, params } = open("postgres")
    const bytes = new Uint8Array([1])
    const at = new Date("2024-02-29T10:20:30.123Z")
    await driver.query("SELECT 1", ['{"a":1}', '"s"', 5, true, at, ["x", null], null, bytes])
    const sent = params[0]!
    expect(sent.slice(0, 6).map(String)).toEqual([
      '{"a":1}',
      '"s"',
      "5",
      "true",
      at.toISOString(),
      '{"x",NULL}',
    ])
    expect(sent.slice(0, 6).every((value) => typeof value === "object")).toBe(true)
    expect(JSON.stringify(sent.slice(0, 4))).toBe('[{"a":1},"s",5,true]')
    expect(sent.slice(6)).toEqual([null, bytes])
  })

  it("sends a text that may be bytes as it is", async () => {
    const { driver, params } = open("postgres")
    await driver.query("SELECT 1", ["\\x01"])
    expect(params[0]).toEqual(["\\x01"])
  })

  it("gives MySQL its parameters as they are", async () => {
    const { driver, params } = open("mysql")
    const given = ["a", 1, null, true, new Uint8Array([1])]
    await driver.query("SELECT ?", given)
    expect(params[0]).toEqual(given)
  })

  it("returns plain arrays of rows and of integers", async () => {
    const { driver } = open("postgres", {
      rows: [{ ints: new Int32Array([1, 2]), raw: new Uint8Array([3]) }],
    })
    const rows = await driver.query("SELECT 1", [])
    expect(rows).toEqual([{ ints: [1, 2], raw: new Uint8Array([3]) }])
    expect(Array.isArray(rows[0]!.ints)).toBe(true)
    expect(Object.keys(rows)).toEqual(["0"])
  })

  it("reads a binary real with the digits PostgreSQL prints", async () => {
    const { driver } = open("postgres", {
      rows: [
        { r: Math.fround(1.1), list: new Float32Array([0.1, 16777216, -0.5]), d: Math.fround(1.1) },
        { r: null, list: null, d: 0.1 },
        { r: 1.1, list: [], d: Infinity },
      ],
      columns: [
        { name: "r", type: 700 },
        { name: "list", type: 1021 },
        { name: "d", type: 701 },
      ],
    })
    expect(await driver.query("SELECT 1", [])).toEqual([
      { r: 1.1, list: [0.1, 16777216, -0.5], d: Math.fround(1.1) },
      { r: null, list: null, d: 0.1 },
      { r: 1.1, list: [], d: Infinity },
    ])
  })

  it("reads the count, and the id only of a MySQL insert that wrote", async () => {
    const mysql = open("mysql", { count: 2, lastInsertRowid: "9007199254740993" })
    expect(await mysql.driver.execute("INSERT INTO t VALUES (1)", [])).toEqual({
      affected: 2,
      insertId: 9007199254740993n,
    })
    expect(await mysql.driver.execute("UPDATE t SET a = 1", [])).toEqual({ affected: 2 })
    const none = open("mysql", { count: 0, lastInsertRowid: 7 })
    expect(await none.driver.execute("INSERT IGNORE INTO t VALUES (1)", [])).toEqual({
      affected: 0,
    })
    const pg = open("postgres", { count: 1, lastInsertRowid: 7 })
    expect(await pg.driver.execute("INSERT INTO t VALUES (1)", [])).toEqual({ affected: 1 })
  })
})

describe("bunSqlDriver and a signal", () => {
  it("sends nothing once it has fired", async () => {
    const { driver, log } = open("postgres")
    const signal = AbortSignal.abort()
    await expect(driver.query("SELECT 1", [], { signal })).rejects.toBeInstanceOf(AbortError)
    await expect(driver.transaction!(async () => {}, { signal })).rejects.toBeInstanceOf(AbortError)
    await expect(driver.pin!(async () => {}, { signal })).rejects.toBeInstanceOf(AbortError)
    expect(log).toEqual([])
  })

  it("cancels a PostgreSQL statement on a connection of its own, which is closed", async () => {
    const { db, log } = open("postgres", { hold: /^SELECT/ })
    const read = db.selectFrom("users").select("id")
    expect(await abortSoon((signal) => read.many({ signal }))).toBeInstanceOf(AbortError)
    await tick()
    expect(log).toEqual(["1 reserve", `1 ${PG_SELECT}`, "1 cancel", "1 close"])
  })

  it("cancels the statement when its time is up", async () => {
    const { db, log } = open("postgres", { hold: /^SELECT/ })
    const read = db.selectFrom("users").select("id")
    await expect(read.many({ timeoutMs: 10 })).rejects.toBeInstanceOf(QueryTimeoutError)
    await tick()
    expect(log).toEqual(["1 reserve", `1 ${PG_SELECT}`, "1 cancel", "1 close"])
  })

  it("gives that connection back when nothing fired", async () => {
    const { db, log } = open("postgres")
    await db.selectFrom("users").select("id").many({ signal: new AbortController().signal })
    expect(log).toEqual(["1 reserve", `1 ${PG_SELECT}`, "1 release"])
  })

  it("withdraws a MySQL statement that waits, on the pool", async () => {
    const { db, log } = open("mysql", { hold: /^SELECT/ })
    const read = db.selectFrom("users").select("id")
    expect(await abortSoon((signal) => read.many({ signal }))).toBeInstanceOf(AbortError)
    expect(log).toEqual([`0 ${MYSQL_SELECT}`, "0 cancel"])
  })

  it("rolls a transaction back once the cancelled statement has settled", async () => {
    const { db, log } = open("postgres", { hold: /^SELECT/ })
    const error = await abortSoon((signal) =>
      db.transaction((trx) => trx.selectFrom("users").select("id").many(), { signal }),
    )
    expect(error).toBeInstanceOf(AbortError)
    await tick()
    expect(log).toEqual([
      "1 reserve",
      "1 BEGIN",
      `1 ${PG_SELECT}`,
      "1 cancel",
      "1 ROLLBACK",
      "1 close",
    ])
  })
})

describe("bunSqlDriver transactions", () => {
  it("begin with their options and settings on PostgreSQL", async () => {
    const { db, log } = open("postgres")
    await db.transaction((trx) => trx.selectFrom("users").select("id").many(), {
      isolation: "SERIALIZABLE",
      readOnly: true,
      settings: { "app.tenant": 7 },
    })
    expect(log).toEqual([
      "1 reserve",
      "1 BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY",
      "1 SELECT set_config($1, $2, true)",
      `1 ${PG_SELECT}`,
      "1 COMMIT",
      "1 release",
    ])
  })

  it("name their level before on MySQL, and unset their settings after", async () => {
    const { db, log } = open("mysql")
    await db.transaction((trx) => trx.selectFrom("users").select("id").many(), {
      isolation: "READ COMMITTED",
      readOnly: true,
      settings: { "app.tenant": 7 },
    })
    expect(log).toEqual([
      "1 reserve",
      "1 SET TRANSACTION ISOLATION LEVEL READ COMMITTED",
      "1 BEGIN READ ONLY",
      "1 SET @app.tenant = ?",
      `1 ${MYSQL_SELECT}`,
      "1 COMMIT",
      "1 SET @app.tenant = NULL",
      "1 release",
    ])
  })

  it("return what the callback returned, also an array of promises", async () => {
    const { driver } = open("postgres")
    const pending = [new Promise<never>(() => {})]
    expect(await driver.transaction!(async () => pending, {})).toBe(pending)
  })

  it("keep the callback's error, and the connection after a ROLLBACK", async () => {
    const { db, log } = open("mysql")
    const boom = new Error("boom")
    await expect(
      db.transaction(
        async () => {
          throw boom
        },
        { settings: { "app.tenant": 7 } },
      ),
    ).rejects.toBe(boom)
    expect(log.slice(-3)).toEqual(["1 ROLLBACK", "1 SET @app.tenant = NULL", "1 release"])
  })

  it("close the connection when the ROLLBACK fails, and say so next to the error", async () => {
    const { db, log } = open("postgres", { failOn: /^ROLLBACK/ })
    const boom = new Error("boom") as Error & { rollbackError?: Error }
    await expect(
      db.transaction(async () => {
        throw boom
      }),
    ).rejects.toBe(boom)
    expect(boom.rollbackError?.cause).toMatchObject({ message: "refused: ROLLBACK" })
    expect(log.at(-1)).toBe("1 close")
  })

  it("close the connection when a statement around the transaction fails", async () => {
    for (const failOn of [/^BEGIN/, /^COMMIT/]) {
      const { db, log } = open("mysql", { failOn })
      await expect(db.transaction(async () => {})).rejects.toMatchObject({
        cause: { message: expect.stringContaining("refused") },
      })
      expect(log.at(-1)).toBe("1 close")
    }
  })

  it("reject a COMMIT the server rolled back, also of a pinned connection", async () => {
    const { db } = open("postgres", {
      commandOf: (text) => (text === "COMMIT" ? "ROLLBACK" : text),
    })
    const work = async () => {}
    await expect(db.transaction(work)).rejects.toBeInstanceOf(TransactionRolledBackError)
    await expect(db.connection((conn) => conn.transaction(work))).rejects.toBeInstanceOf(
      TransactionRolledBackError,
    )
  })
})

describe("bunSqlDriver copies", () => {
  const people = function* (count: number, then?: Error) {
    for (let i = 0; i < count; i++) yield { name: `n${i}` }
    if (then) throw then
  }

  it("write to the stream of the query and read its count", async () => {
    const { db, log } = open("postgres")
    expect(await db.copyInto("users", people(250))).toEqual({ rows: 250, method: "copy" })
    expect(log).toEqual(['0 COPY "users" ("name") FROM STDIN'])
  })

  it("abort the stream when the source throws, whose error comes back", async () => {
    const mock = open("postgres")
    const broken = new Error("file is gone")
    await expect(mock.db.copyInto("users", people(150, broken))).rejects.toBe(broken)
    expect(mock.aborted).toEqual([broken])
  })

  it("reject with what the server refused", async () => {
    const { db } = open("postgres", { refuseCopy: true })
    await expect(db.copyInto("users", people(3))).rejects.toMatchObject({
      cause: { message: "bad row" },
    })
  })

  it("stop when the signal fires while the source is slow", async () => {
    const mock = open("postgres")
    const endless = async function* () {
      yield* people(100)
      await new Promise(() => {})
    }
    const error = await abortSoon((signal) => mock.db.copyInto("users", endless(), { signal }))
    expect(error).toBeInstanceOf(AbortError)
    expect(mock.aborted[0]).toBeInstanceOf(AbortError)
    await tick()
    expect(mock.log.at(-1)).toBe("1 close")
  })
})

describe("bunSqlDriver({ init })", () => {
  const SET = "SET SESSION something = 1"

  it.each(["postgres", "mysql"] as const)("sets each %s connection up once", async (adapter) => {
    const { db, log } = open(adapter, {}, { init: (on) => on.unsafe(SET) })
    const read = () => db.selectFrom("users").select("id").many()
    await Promise.all([read(), read()])
    await read()
    await db.transaction(async (trx) => trx.selectFrom("users").select("id").many())
    expect(log.filter((line) => line.endsWith(SET))).toEqual([`1 ${SET}`, `2 ${SET}`])
    const select = adapter === "postgres" ? PG_SELECT : MYSQL_SELECT
    expect(log.indexOf(`1 ${SET}`)).toBeLessThan(log.indexOf(`1 ${select}`))
  })

  it("closes a connection it fails on, and sets the next one up", async () => {
    let failures = 1
    const { db, log } = open(
      "postgres",
      {},
      {
        init(on) {
          if (failures-- > 0) throw new Error("refused")
          return on.unsafe(SET)
        },
      },
    )
    const read = () => db.selectFrom("users").select("id").many()
    await expect(read()).rejects.toMatchObject({ cause: { message: "refused" } })
    expect(log.at(-1)).toBe("1 close")
    await read()
    expect(log.filter((line) => line.endsWith(SET))).toEqual([`2 ${SET}`])
  })
})

describe("bunSqlDriver", () => {
  it("refuses a stream", async () => {
    const { db, log } = open("postgres")
    const reading = async () => {
      for await (const _ of db.selectFrom("users").select("id").stream()) break
    }
    await expect(reading()).rejects.toBeInstanceOf(UnsupportedDriverFeatureError)
    expect(log).toEqual([])
  })

  it("close() closes the client", async () => {
    const mock = open("mysql")
    await mock.db.close()
    expect(mock.ended).toBe(true)
  })
})
