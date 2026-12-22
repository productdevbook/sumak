import { describe, expect, it } from "vitest"

import { AbortError } from "../../src/driver/types.ts"
import type {
  PostgresJsClient,
  PostgresJsDriverOptions,
  PostgresJsQuery,
  PostgresJsReserved,
} from "../../src/drivers/postgres-js.ts"
import { postgresJsDriver } from "../../src/drivers/postgres-js.ts"
import { QueryTimeoutError, TransactionRolledBackError } from "../../src/errors.ts"
import { tick, usersDb } from "../driver/recording-driver.ts"

interface Sent {
  readonly on: number
  readonly text: string
  readonly args: readonly unknown[]
  readonly options: unknown
  parsers?: Record<number, (raw: string) => unknown>
}

interface Mock {
  rows?: (text: string) => Record<string, unknown>[]
  commandOf?: (text: string) => string
  /** A statement it matches runs until `cancel()` stops it. */
  hold?: RegExp
  /** The rows of a held statement were on their way when `cancel()` was called. */
  lateRows?: boolean
  /** The connection is lost after the first batch of a cursor, which then ends without a word. */
  lost?: boolean
  failOn?: RegExp
  refuseCopy?: boolean
}

/** Answers as `postgres` does: a query is sent when it is awaited, 0 stands for the pool itself. */
function mockSql(opts: Mock = {}) {
  const sent: Sent[] = []
  const log: string[] = []
  const written: string[] = []
  const marks = new Map<number, Set<string>>()
  const idle: number[] = []
  let opened = 0
  let ended = false
  let copyError: Error | undefined

  const answer = (entry: Sent, stopped: Promise<never>) => {
    sent.push(entry)
    const { text, on } = entry
    log.push(`${on} ${text}`)
    if (opts.failOn?.test(text)) return Promise.reject(new Error(`refused: ${text}`))
    if (opts.hold?.test(text)) return stopped
    let rows = opts.rows?.(text) ?? []
    const read = /current_setting\('([^']+)'/.exec(text)?.[1]
    if (read) rows = [{ mark: marks.get(on)?.has(read) ? "done" : null }]
    const mark = /set_config\('([^']+)', 'done'/.exec(text)?.[1]
    if (mark) marks.set(on, (marks.get(on) ?? new Set()).add(mark))
    const command = opts.commandOf?.(text) ?? text.split(" ")[0]!
    return Promise.resolve(Object.assign([...rows], { count: rows.length, command }))
  }

  const queryable = (on: number) => ({
    unsafe(text: string, args: unknown[] = [], options?: unknown): PostgresJsQuery {
      const entry: Sent = { on, text, args, options }
      let stop = (_error: Error): void => {}
      const stopped = new Promise<never>((resolve, reject) => {
        stop = opts.lateRows ? () => resolve([{ id: 1 }] as never) : reject
      })
      stopped.catch(() => {})
      let sending: Promise<any> | undefined
      const send = () => (sending ??= answer(entry, stopped))
      const query: PostgresJsQuery = {
        get statement() {
          return opts.lost ? null : {}
        },
        // eslint-disable-next-line unicorn/no-thenable
        then: (resolve, reject) => send().then(resolve, reject),
        parsers(parsers) {
          entry.parsers = parsers
          return query
        },
        cursor: (size) => ({
          [Symbol.asyncIterator]() {
            let at = 0
            return {
              async next() {
                const rows = (await send()) as unknown[]
                if (opts.lost && at > 0) return { done: true, value: undefined }
                log.push(`${on} fetch ${size}`)
                const value = rows.slice(at, at + size)
                at += size
                return value.length === 0
                  ? { done: true, value: undefined }
                  : { done: false, value }
              },
              async return() {
                log.push(`${on} close cursor`)
                return { done: true, value: undefined }
              },
            }
          },
        }),
        async writable() {
          await send()
          const listeners: Record<string, ((error: Error) => void)[]> = { error: [], finish: [] }
          const tell = (event: string, error?: Error) =>
            queueMicrotask(() => listeners[event]!.forEach((listener) => listener(error!)))
          const stream = {
            count: undefined as number | undefined,
            write: (chunk: string, callback: () => void) => {
              written.push(chunk)
              if (opts.refuseCopy) tell("error", new Error("bad row"))
              else callback()
            },
            end: () => {
              stream.count = written.join("").split("\n").length - 1
              tell("finish")
            },
            destroy: (error?: Error) => {
              copyError = error
              tell("error", new Error("COPY from stdin failed"))
            },
            on: (event: string, listener: (error: Error) => void) =>
              listeners[event]!.push(listener),
          }
          return stream as never
        },
        async cancel() {
          log.push(`${on} cancel`)
          stop(new Error("canceling statement due to user request"))
        },
      }
      return query
    },
    typed: (value: string | null, oid: number) => ({ value, oid }),
  })

  const client: PostgresJsClient = {
    ...queryable(0),
    async reserve() {
      const on = idle.shift() ?? ++opened
      log.push(`${on} reserve`)
      const reserved: PostgresJsReserved = {
        ...queryable(on),
        release() {
          log.push(`${on} release`)
          idle.push(on)
        },
      }
      return reserved
    },
    async end() {
      ended = true
    },
  }
  return {
    client,
    sent,
    log,
    written,
    get ended() {
      return ended
    },
    get copyError() {
      return copyError
    },
  }
}

const SELECT = 'SELECT "id" FROM "users"'
const open = (mock: Mock = {}, options?: PostgresJsDriverOptions) => {
  const sql = mockSql(mock)
  const driver = postgresJsDriver(sql.client, options)
  return Object.assign(sql, { driver, db: usersDb("pg", driver) })
}
const abortSoon = async (run: (signal: AbortSignal) => Promise<unknown>) => {
  const controller = new AbortController()
  const call = run(controller.signal).catch((error: unknown) => error)
  await tick()
  controller.abort("gone")
  return call
}

describe("postgresJsDriver", () => {
  it("sends every parameter as text of an open type, so a json string is not encoded twice", async () => {
    const { driver, sent } = open()
    const at = new Date("2024-02-29T10:20:30.123Z")
    await driver.query("SELECT 1", ['"a"', 1, true, null, at, new Uint8Array([1]), ["x", null]])
    expect(sent[0]!.args).toEqual(
      ['"a"', "1", "true", null, "2024-02-29T10:20:30.123Z", "\\x01", '{"x",NULL}'].map(
        (value) => ({
          value,
          oid: 705,
        }),
      ),
    )
  })

  it("reads timestamp, date and interval as text, whatever parsers the client has", async () => {
    const { driver, sent } = open()
    await driver.query("SELECT 1", [])
    const { parsers } = sent[0]!
    expect(Object.keys(parsers!).map(Number)).toEqual([1082, 1114, 1115, 1182, 1186, 1187])
    for (const parse of Object.values(parsers!)) expect(parse("2024-02-29")).toBe("2024-02-29")
  })

  it("returns a plain array of rows, and the count of a write", async () => {
    const { driver } = open({ rows: () => [{ id: 1 }, { id: 2 }] })
    const rows = await driver.query("SELECT id", [])
    expect(rows).toEqual([{ id: 1 }, { id: 2 }])
    expect(Object.keys(rows)).toEqual(["0", "1"])
    expect(await driver.execute("UPDATE t SET a = 1", [])).toEqual({ affected: 2 })
  })

  it.each([
    [undefined, false],
    [{ prepare: true }, true],
  ])("with the options %j prepares: %j", async (options, prepare) => {
    const { driver, sent } = open({}, options)
    await driver.query("SELECT 1", [])
    expect(sent[0]!.options).toEqual({ prepare })
  })

  it("sends nothing when the signal has fired", async () => {
    const { driver, log } = open()
    const signal = AbortSignal.abort()
    await expect(driver.query("SELECT 1", [], { signal })).rejects.toBeInstanceOf(AbortError)
    await expect(driver.execute("SELECT 1", [], { signal })).rejects.toBeInstanceOf(AbortError)
    await expect(driver.transaction!(async () => {}, { signal })).rejects.toBeInstanceOf(AbortError)
    await expect(driver.pin!(async () => {}, { signal })).rejects.toBeInstanceOf(AbortError)
    expect(log).toEqual([])
  })

  it("cancels the statement when the signal fires, and rejects at once", async () => {
    const { db, log } = open({ hold: /^SELECT/ })
    const users = db.selectFrom("users").select("id")
    expect(await abortSoon((signal) => users.many({ signal }))).toBeInstanceOf(AbortError)
    expect(log).toEqual([`0 ${SELECT}`, "0 cancel"])
  })

  it("cancels the statement when its time is up", async () => {
    const { db, log } = open({ hold: /^SELECT/ })
    const users = db.selectFrom("users").select("id")
    await expect(users.many({ timeoutMs: 10 })).rejects.toBeInstanceOf(QueryTimeoutError)
    expect(log).toEqual([`0 ${SELECT}`, "0 cancel"])
  })

  it("close() ends the client", async () => {
    const mock = open()
    await mock.db.close()
    expect(mock.ended).toBe(true)
  })
})

describe("postgresJsDriver transactions", () => {
  it("run on one reserved connection, with their options and settings", async () => {
    const { db, log, sent } = open()
    const result = await db.transaction((trx) => trx.selectFrom("users").select("id").many(), {
      isolation: "SERIALIZABLE",
      readOnly: true,
      settings: { "app.tenant": 7 },
    })
    expect(result).toEqual([])
    expect(log).toEqual([
      "1 reserve",
      "1 BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY",
      "1 SELECT set_config($1, $2, true)",
      `1 ${SELECT}`,
      "1 COMMIT",
      "1 release",
    ])
    expect(sent[1]!.args).toEqual([
      { value: "app.tenant", oid: 705 },
      { value: "7", oid: 705 },
    ])
  })

  it("roll back and keep the error thrown", async () => {
    const { db, log } = open()
    const boom = new Error("boom")
    await expect(
      db.transaction(async () => {
        throw boom
      }),
    ).rejects.toBe(boom)
    expect(log).toEqual(["1 reserve", "1 BEGIN", "1 ROLLBACK", "1 release"])
  })

  it("say what a failed ROLLBACK said, next to the error thrown", async () => {
    const { db, log } = open({ failOn: /^ROLLBACK/ })
    const boom = new Error("boom") as Error & { rollbackError?: Error }
    await expect(
      db.transaction(async () => {
        throw boom
      }),
    ).rejects.toBe(boom)
    expect(boom.rollbackError?.cause).toMatchObject({ message: "refused: ROLLBACK" })
    expect(log.at(-1)).toBe("1 release")
  })

  it("reject a COMMIT the server answers with ROLLBACK, also of a pinned connection", async () => {
    const { db } = open({ commandOf: (text) => (text === "COMMIT" ? "ROLLBACK" : text) })
    const work = async () => {}
    await expect(db.transaction(work)).rejects.toBeInstanceOf(TransactionRolledBackError)
    await expect(db.connection((conn) => conn.transaction(work))).rejects.toBeInstanceOf(
      TransactionRolledBackError,
    )
  })

  it("cancel the statement that runs, then roll back", async () => {
    const { db, log } = open({ hold: /^SELECT/ })
    const error = await abortSoon((signal) =>
      db.transaction((trx) => trx.selectFrom("users").select("id").many(), { signal }),
    )
    expect(error).toBeInstanceOf(AbortError)
    await tick()
    expect(log).toEqual([
      "1 reserve",
      "1 BEGIN",
      `1 ${SELECT}`,
      "1 cancel",
      "1 ROLLBACK",
      "1 release",
    ])
  })
})

describe("postgresJsDriver streams", () => {
  const rows = () => Array.from({ length: 5 }, (_, id) => ({ id }))

  it("read a cursor batch by batch", async () => {
    const { db, log } = open({ rows })
    const ids: number[] = []
    for await (const { id } of db.selectFrom("users").select("id").stream({ batchSize: 2 })) {
      ids.push(id)
    }
    expect(ids).toEqual([0, 1, 2, 3, 4])
    expect(log).toEqual([
      `0 ${SELECT}`,
      ...Array.from({ length: 4 }, () => "0 fetch 2"),
      "0 close cursor",
    ])
  })

  it("close the cursor on a break", async () => {
    const { db, log } = open({ rows })
    for await (const _ of db.selectFrom("users").select("id").stream({ batchSize: 2 })) break
    expect(log).toEqual([`0 ${SELECT}`, "0 fetch 2", "0 close cursor"])
  })

  it("stop when the signal fires, between two rows and while waiting for them", async () => {
    const { db } = open({ rows })
    const controller = new AbortController()
    const seen: number[] = []
    const read = async () => {
      const users = db.selectFrom("users").select("id")
      for await (const { id } of users.stream({ signal: controller.signal })) {
        seen.push(id)
        if (id === 1) controller.abort()
      }
    }
    await expect(read()).rejects.toBeInstanceOf(AbortError)
    expect(seen).toEqual([0, 1])

    const held = open({ hold: /^SELECT/ })
    const error = await abortSoon(async (signal) => {
      for await (const _ of held.db.selectFrom("users").select("id").stream({ signal })) break
    })
    expect(error).toBeInstanceOf(AbortError)
    expect(held.log).toContain("0 cancel")
  })

  it("close the cursor after a batch that came in spite of the cancel", async () => {
    const { db, log } = open({ hold: /^SELECT/, lateRows: true })
    const error = await abortSoon(async (signal) => {
      for await (const _ of db.selectFrom("users").select("id").stream({ signal })) break
    })
    expect(error).toBeInstanceOf(AbortError)
    await tick()
    expect(log).toEqual([`0 ${SELECT}`, "0 cancel", "0 fetch 100", "0 close cursor"])
  })

  it("reject when the connection was lost before the last batch", async () => {
    const { db } = open({ rows, lost: true })
    const seen: number[] = []
    const read = async () => {
      for await (const { id } of db.selectFrom("users").select("id").stream({ batchSize: 2 })) {
        seen.push(id)
      }
    }
    await expect(read()).rejects.toMatchObject({ kind: "connection" })
    expect(seen).toEqual([0, 1])
  })
})

describe("postgresJsDriver copies", () => {
  const people = function* (count: number, then?: Error) {
    for (let i = 0; i < count; i++) yield { name: `n${i}` }
    if (then) throw then
  }

  it("write to the client's stream and count what the server stored", async () => {
    const { db, log, written } = open()
    expect(await db.copyInto("users", people(250))).toEqual({ rows: 250, method: "copy" })
    expect(log).toEqual(['0 COPY "users" ("name") FROM STDIN'])
    expect(written.join("").split("\n")).toHaveLength(251)
  })

  it("destroy the stream when the source throws, whose error comes back", async () => {
    const mock = open()
    const broken = new Error("file is gone")
    await expect(mock.db.copyInto("users", people(150, broken))).rejects.toBe(broken)
    expect(mock.copyError).toBe(broken)
  })

  it("reject with what the server refused", async () => {
    const { db } = open({ refuseCopy: true })
    await expect(db.copyInto("users", people(3))).rejects.toMatchObject({
      cause: { message: "bad row" },
    })
  })

  it("stop when the signal fires, before the stream is open and after", async () => {
    const held = open({ hold: /^COPY/ })
    const early = await abortSoon((signal) => held.db.copyInto("users", people(1), { signal }))
    expect(early).toBeInstanceOf(AbortError)
    expect(held.log.at(-1)).toBe("0 cancel")

    const mock = open()
    const endless = async function* () {
      yield* people(100)
      await new Promise(() => {})
    }
    const late = await abortSoon((signal) => mock.db.copyInto("users", endless(), { signal }))
    expect(late).toBeInstanceOf(AbortError)
    expect(mock.copyError).toBeInstanceOf(AbortError)
  })
})

describe("postgresJsDriver({ init })", () => {
  const SET = "SET statement_timeout = 1"
  const init = (on: PostgresJsReserved) => on.unsafe(SET)
  const setUps = (log: readonly string[]) => log.filter((line) => line.endsWith(SET))

  it("sets each connection up once, before its first statement", async () => {
    const { db, log } = open({}, { init })
    const read = () => db.selectFrom("users").select("id").many()
    await Promise.all([read(), read()])
    await read()
    expect(setUps(log)).toEqual([`1 ${SET}`, `2 ${SET}`])
    const first = log.filter((line) => line.startsWith("1 ")).map((line) => line.slice(2))
    expect(first.indexOf(SET)).toBeLessThan(first.indexOf(SELECT))
    await db.transaction(async (trx) => trx.selectFrom("users").select("id").many())
    for await (const _ of db.selectFrom("users").select("id").stream()) break
    expect(setUps(log)).toHaveLength(2)
    expect(log.filter((line) => line.endsWith("reserve"))).toHaveLength(
      log.filter((line) => line.endsWith("release")).length,
    )
  })

  it("runs again on a connection it failed on, whose statement was not sent", async () => {
    let failures = 1
    const { db, log } = open(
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
    expect(log.filter((line) => line.endsWith(SELECT))).toEqual([])
    expect(log.at(-1)).toBe("1 release")
    await read()
    expect(setUps(log)).toEqual([`1 ${SET}`])
  })
})
