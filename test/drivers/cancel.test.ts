import { describe, expect, it } from "vitest"

import { AbortError } from "../../src/driver/types.ts"
import { mssqlDriver } from "../../src/drivers/mssql.ts"
import type { MssqlRequest } from "../../src/drivers/mssql.ts"
import { mysql2Driver } from "../../src/drivers/mysql2.ts"
import { pgDriver } from "../../src/drivers/pg.ts"
import { DbError, QueryTimeoutError } from "../../src/errors.ts"
import { tick, usersDb } from "../driver/recording-driver.ts"

/** A statement that runs until the server stops it or the test lets it finish. */
class Held {
  #settle: { resolve: (value: unknown) => void; reject: (error: Error) => void }[] = []
  readonly log: string[]
  constructor(log: string[]) {
    this.log = log
  }
  start(): Promise<any> {
    return new Promise((resolve, reject) => {
      this.#settle.push({ resolve, reject })
    })
  }
  finish(value: unknown): void {
    for (const { resolve } of this.#settle.splice(0)) resolve(value)
    this.log.push("statement finished")
  }
  stop(error: Error): void {
    for (const { reject } of this.#settle.splice(0)) reject(error)
    this.log.push("statement stopped")
  }
}

const abortAfterStart = async (run: (signal: AbortSignal) => Promise<unknown>) => {
  const controller = new AbortController()
  const call = run(controller.signal).catch((e: unknown) => e)
  await tick()
  controller.abort("gone")
  return call
}

function mockPg(opts: { connect?: () => Promise<void> } = {}) {
  const log: string[] = []
  const held = new Held(log)
  const listeners: ((error: Error) => void)[] = []
  class Client {
    readonly config: unknown
    constructor(config?: unknown) {
      this.config = config
    }
    getTypeParser() {
      return (value: string): unknown => value
    }
    on(event: string) {
      log.push(`cancel listens to ${event}`)
    }
    async connect() {
      log.push(`cancel connects ${JSON.stringify(this.config)}`)
      await opts.connect?.()
    }
    async query(sql: string, values: readonly unknown[]) {
      log.push(`${sql} ${JSON.stringify(values)}`)
      held.stop(
        Object.assign(new Error("canceling statement due to user request"), { code: "57014" }),
      )
    }
    async end() {
      log.push("cancel ends")
    }
  }
  const client = {
    processID: 41,
    async query(q: string | { text: string }) {
      const sql = typeof q === "string" ? q : q.text
      log.push(sql)
      if (sql.startsWith("SELECT")) return held.start()
      return { rows: [], rowCount: 0, command: sql.split(" ")[0]! }
    },
    on: (_event: "error", listener: (error: Error) => void) => listeners.push(listener),
    removeListener: (_event: "error", listener: (error: Error) => void) =>
      listeners.splice(listeners.indexOf(listener), 1),
    release: (err?: Error | boolean) => {
      log.push(err ? "destroyed" : "released")
    },
  }
  const pool = {
    options: { host: "db" },
    Client,
    async query(q: string | { text: string }) {
      log.push(`pool: ${typeof q === "string" ? q : q.text}`)
      return held.start()
    },
    connect: async () => client,
  }
  return { log, held, client, pool, listeners }
}

const SELECT = 'SELECT "id" FROM "users"'
const STOP = ["cancel listens to error", 'cancel connects {"host":"db"}']
const CANCEL = "SELECT pg_cancel_backend($1) [41]"
const done = { rows: [{ id: 1 }], rowCount: 1, command: "SELECT" }

describe("pgDriver stops an abandoned statement", () => {
  it("over a client of its own, then destroys the pooled one once", async () => {
    const { log, pool, listeners } = mockPg()
    const users = usersDb("pg", pgDriver(pool)).selectFrom("users").select("id")
    const error = await abortAfterStart((signal) => users.many({ signal }))
    expect(error).toBeInstanceOf(AbortError)
    await tick()
    expect(log).toEqual([SELECT, ...STOP, CANCEL, "statement stopped", "cancel ends", "destroyed"])
    expect(listeners).toEqual([])
  })

  it("rejects at once, also when the cancel client never connects", async () => {
    const { log, pool } = mockPg({ connect: () => new Promise(() => {}) })
    const users = usersDb("pg", pgDriver(pool)).selectFrom("users").select("id")
    expect(await abortAfterStart((signal) => users.many({ signal }))).toBeInstanceOf(AbortError)
    expect(log).toEqual([SELECT, ...STOP])
  })

  it("does the same for a time limit", async () => {
    const { log, pool } = mockPg()
    const users = usersDb("pg", pgDriver(pool)).selectFrom("users").select("id")
    await expect(users.many({ timeoutMs: 10 })).rejects.toBeInstanceOf(QueryTimeoutError)
    await tick()
    expect(log.slice(-4)).toEqual([CANCEL, "statement stopped", "cancel ends", "destroyed"])
  })

  it("rejects at once when every connection is busy, and gives the late one back", async () => {
    const { log, pool, client } = mockPg()
    let free = (_client: typeof client): void => {}
    const busy = {
      ...pool,
      connect: () =>
        new Promise<typeof client>((resolve) => {
          free = resolve
        }),
    }
    const users = usersDb("pg", pgDriver(busy)).selectFrom("users").select("id")
    expect(await abortAfterStart((signal) => users.many({ signal }))).toBeInstanceOf(AbortError)
    free(client)
    await tick()
    expect(log).toEqual(["released"])
  })

  it("sends no cancel once the statement has settled", async () => {
    let connected = (): void => {}
    const mock = mockPg({
      connect: () =>
        new Promise<void>((resolve) => {
          connected = resolve
        }),
    })
    const users = usersDb("pg", pgDriver(mock.pool)).selectFrom("users").select("id")
    await abortAfterStart((signal) => users.many({ signal }))
    mock.held.finish(done)
    await tick()
    connected()
    await tick()
    expect(mock.log).toEqual([SELECT, ...STOP, "statement finished", "cancel ends", "destroyed"])
  })

  it("rejects the same way when the cancel fails, and waits for the statement", async () => {
    const mock = mockPg({ connect: () => Promise.reject(new Error("too many clients")) })
    const users = usersDb("pg", pgDriver(mock.pool)).selectFrom("users").select("id")
    const error = await abortAfterStart((signal) => users.many({ signal }))
    expect(error).toBeInstanceOf(AbortError)
    expect((error as Error).cause).toBe("gone")
    await tick()
    expect(mock.log).toEqual([SELECT, ...STOP, "cancel ends"])
    mock.held.finish(done)
    await tick()
    expect(mock.log.slice(-2)).toEqual(["statement finished", "destroyed"])
  })

  it("in a transaction: cancel, the statement settles, ROLLBACK, destroy", async () => {
    const { log, pool } = mockPg()
    const db = usersDb("pg", pgDriver(pool))
    const error = await abortAfterStart((signal) =>
      db.transaction((trx) => trx.selectFrom("users").select("id").many(), { signal }),
    )
    expect(error).toBeInstanceOf(AbortError)
    await tick()
    expect(log).toEqual([
      "BEGIN",
      SELECT,
      ...STOP,
      CANCEL,
      "statement stopped",
      "cancel ends",
      "ROLLBACK",
      "destroyed",
    ])
  })

  it("uses a pooled client with a signal, and hands it back when nothing fires", async () => {
    const mock = mockPg()
    const users = usersDb("pg", pgDriver(mock.pool)).selectFrom("users").select("id")
    const controller = new AbortController()
    const call = users.many({ signal: controller.signal })
    await tick()
    mock.held.finish(done)
    expect(await call).toEqual([{ id: 1 }])
    controller.abort()
    await tick()
    expect(mock.log).toEqual([SELECT, "statement finished", "released"])
  })

  it("destroys a client that reported an error while it was out", async () => {
    const mock = mockPg()
    const users = usersDb("pg", pgDriver(mock.pool)).selectFrom("users").select("id")
    const call = users.many({ signal: new AbortController().signal })
    await tick()
    mock.listeners[0]!(new Error("Connection terminated unexpectedly"))
    mock.held.finish(done)
    await call
    expect(mock.log.at(-1)).toBe("destroyed")
  })

  it('opens nothing with cancel: "local"', async () => {
    const { log, pool } = mockPg()
    const users = usersDb("pg", pgDriver(pool, { cancel: "local" }))
      .selectFrom("users")
      .select("id")
    expect(await abortAfterStart((signal) => users.many({ signal }))).toBeInstanceOf(AbortError)
    await tick()
    expect(log).toEqual([`pool: ${SELECT}`])
  })

  it("holds the next statement of a single client back until the cancel is over", async () => {
    let connected = (): void => {}
    const mock = mockPg({
      connect: () =>
        new Promise<void>((resolve) => {
          connected = resolve
        }),
    })
    const { processID, query } = mock.client
    const driver = pgDriver(
      { processID, query },
      { cancelClient: () => new mock.pool.Client({ host: "db" }) },
    )
    const db = usersDb("pg", driver)
    const users = db.selectFrom("users").select("id")
    await abortAfterStart((signal) => users.many({ signal }))
    const next = db.deleteFrom("users").allRows().exec()
    await tick()
    expect(mock.log).toEqual([SELECT, ...STOP])
    connected()
    await next
    expect(mock.log.slice(3)).toEqual([
      CANCEL,
      "statement stopped",
      "cancel ends",
      'DELETE FROM "users"',
    ])
  })

  it("sends nothing on a signal that has already fired", async () => {
    const { log, pool } = mockPg()
    const users = usersDb("pg", pgDriver(pool)).selectFrom("users").select("id")
    await expect(users.many({ signal: AbortSignal.abort() })).rejects.toBeInstanceOf(AbortError)
    expect(log).toEqual([])
  })
})

function mockMysql() {
  const log: string[] = []
  const held = new Held(log)
  const send = async (q: string | { sql: string }): Promise<[any, unknown]> => {
    const sql = typeof q === "string" ? q : q.sql
    log.push(sql)
    if (sql.startsWith("SELECT")) return held.start()
    return [{ affectedRows: 0 }, []]
  }
  const connection = {
    threadId: 7,
    query: send,
    release: () => void log.push("released"),
    destroy: () => void log.push("destroyed"),
  }
  const pool = { query: send, getConnection: async () => connection }
  const cancelConnection = async () => ({
    async query(sql: string) {
      log.push(sql)
      held.stop(
        Object.assign(new Error("Query execution was interrupted"), {
          code: "ER_QUERY_INTERRUPTED",
          errno: 1317,
        }),
      )
    },
    async end() {
      log.push("cancel ends")
    },
  })
  return { log, held, pool, connection, cancelConnection }
}

describe("mysql2Driver stops an abandoned statement", () => {
  const MY_SELECT = "SELECT `id` FROM `users`"

  it("with KILL QUERY over cancelConnection, then destroys the connection once", async () => {
    const { log, pool, cancelConnection } = mockMysql()
    const db = usersDb("mysql", mysql2Driver(pool, { cancelConnection }))
    const users = db.selectFrom("users").select("id")
    expect(await abortAfterStart((signal) => users.many({ signal }))).toBeInstanceOf(AbortError)
    await tick()
    expect(log).toEqual([
      MY_SELECT,
      "KILL QUERY 7",
      "statement stopped",
      "cancel ends",
      "destroyed",
    ])
  })

  it("in a transaction: kill, the statement settles, ROLLBACK, destroy", async () => {
    const { log, pool, cancelConnection } = mockMysql()
    const db = usersDb("mysql", mysql2Driver(pool, { cancelConnection }))
    await expect(
      db.transaction((trx) => trx.selectFrom("users").select("id").many(), { timeoutMs: 20 }),
    ).rejects.toMatchObject({ message: "transaction timed out after 20 ms" })
    await tick()
    expect(log).toEqual([
      "START TRANSACTION",
      MY_SELECT,
      "KILL QUERY 7",
      "statement stopped",
      "cancel ends",
      "ROLLBACK",
      "destroyed",
    ])
  })

  it("rejects the same way when cancelConnection fails", async () => {
    const { log, held, pool } = mockMysql()
    const cancelConnection = () => Promise.reject(new Error("Too many connections"))
    const db = usersDb("mysql", mysql2Driver(pool, { cancelConnection }))
    const users = db.selectFrom("users").select("id")
    expect(await abortAfterStart((signal) => users.many({ signal }))).toBeInstanceOf(AbortError)
    held.finish([[{ id: 1 }], []])
    await tick()
    expect(log).toEqual([MY_SELECT, "statement finished", "destroyed"])
  })

  it("only stops waiting without it", async () => {
    const { log, pool } = mockMysql()
    const users = usersDb("mysql", mysql2Driver(pool)).selectFrom("users").select("id")
    expect(await abortAfterStart((signal) => users.many({ signal }))).toBeInstanceOf(AbortError)
    await tick()
    expect(log).toEqual([MY_SELECT])
  })
})

describe("mssqlDriver stops an abandoned statement", () => {
  function mockMssql() {
    const log: string[] = []
    const held = new Held(log)
    const request = (): MssqlRequest => {
      const self: MssqlRequest = {
        input: () => self,
        async query(sql) {
          log.push(sql)
          return held.start()
        },
        cancel() {
          log.push("request.cancel()")
          held.stop(Object.assign(new Error("Canceled."), { code: "ECANCEL" }))
        },
      }
      return self
    }
    const pool = {
      request,
      transaction: () => ({
        begin: async () => void log.push("BEGIN"),
        commit: async () => void log.push("COMMIT"),
        rollback: async () => void log.push("ROLLBACK"),
        request,
      }),
    }
    return { log, held, pool }
  }
  const MS_SELECT = "SELECT [id] FROM [users]"

  it("with request.cancel()", async () => {
    const { log, pool } = mockMssql()
    const users = usersDb("mssql", mssqlDriver(pool)).selectFrom("users").select("id")
    expect(await abortAfterStart((signal) => users.many({ signal }))).toBeInstanceOf(AbortError)
    expect(log).toEqual([MS_SELECT, "request.cancel()", "statement stopped"])
  })

  it("in a transaction before ROLLBACK", async () => {
    const { log, pool } = mockMssql()
    const db = usersDb("mssql", mssqlDriver(pool))
    await abortAfterStart((signal) =>
      db.transaction((trx) => trx.selectFrom("users").select("id").many(), { signal }),
    )
    await tick()
    expect(log).toEqual(["BEGIN", MS_SELECT, "request.cancel()", "statement stopped", "ROLLBACK"])
  })

  it("cancels nothing after the statement settled", async () => {
    const { log, held, pool } = mockMssql()
    const users = usersDb("mssql", mssqlDriver(pool)).selectFrom("users").select("id")
    const controller = new AbortController()
    const call = users.many({ signal: controller.signal })
    await tick()
    held.finish({ recordset: [{ id: 1 }], rowsAffected: [1] })
    await call
    controller.abort()
    expect(log).toEqual([MS_SELECT, "statement finished"])
  })
})

describe("someone else stopping the statement", () => {
  it("is a DbError of kind cancelled", async () => {
    const { held, pool } = mockMysql()
    const users = usersDb("mysql", mysql2Driver(pool)).selectFrom("users").select("id")
    const call = users.many().catch((e: unknown) => e)
    await tick()
    held.stop(Object.assign(new Error("Query execution was interrupted"), { errno: 1317 }))
    const error = await call
    expect(error).toBeInstanceOf(DbError)
    expect(error).toMatchObject({ kind: "cancelled", nativeCode: 1317 })
  })
})
