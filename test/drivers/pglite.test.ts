import type { PGlite } from "@electric-sql/pglite"
import { beforeAll, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { pgliteDriver } from "../../src/drivers/pglite.ts"
import type { PgliteDatabase, PgliteDriverOptions } from "../../src/drivers/pglite.ts"
import { TransactionRolledBackError, UnsupportedDriverFeatureError } from "../../src/errors.ts"
import { date, integer, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { sharedPglite } from "../integration/shared-pglite.ts"

const schema = defineSchema({
  tables: { users: { id: integer().primaryKey(), name: text().notNull() } },
})
const open = (pg: PgliteDatabase, options?: PgliteDriverOptions) =>
  sumak({ dialect: pgDialect(), driver: pgliteDriver(pg, options), schema })

interface Mock extends PgliteDatabase {
  readonly log: string[]
  readonly parsers: unknown[]
}

/** Writes down what a client is asked; `tx:` marks what goes through the transaction it hands out. */
function mock(fail: (sql: string) => unknown = () => undefined): Mock {
  const log: string[] = []
  const parsers: unknown[] = []
  const on = (prefix: string): PgliteDatabase["query"] =>
    async function query(sql, params, options) {
      log.push(`${prefix}${sql}${params?.length ? ` ${JSON.stringify(params)}` : ""}`)
      parsers.push(options?.parsers)
      const error = fail(sql)
      if (error !== undefined) throw error
      return { rows: [], affectedRows: 0 }
    }
  return {
    log,
    parsers,
    query: on(""),
    async transaction(fn) {
      log.push("BEGIN")
      try {
        const value = await fn({ query: on("tx: ") })
        log.push("COMMIT")
        return value
      } catch (error) {
        log.push("ROLLBACK")
        throw error
      }
    },
  }
}

const one = { sql: "SELECT 1", params: [] }

describe("pgliteDriver, statement by statement", () => {
  it("runs a transaction through the client's own, with nothing added", async () => {
    const pg = mock()
    await open(pg).transaction((trx) => trx.executeCompiled(one))
    expect(pg.log).toEqual(["BEGIN", "tx: SELECT 1", "COMMIT"])
  })

  it("sends the options and the settings before the first statement", async () => {
    const pg = mock()
    await open(pg).transaction((trx) => trx.executeCompiled(one), {
      isolation: "SERIALIZABLE",
      readOnly: true,
      deferrable: true,
      settings: { "app.tenant_id": 7 },
    })
    expect(pg.log).toEqual([
      "BEGIN",
      "tx: SET TRANSACTION ISOLATION LEVEL SERIALIZABLE READ ONLY DEFERRABLE",
      'tx: SELECT set_config($1, $2, true) ["app.tenant_id","7"]',
      "tx: SELECT 1",
      "COMMIT",
    ])
  })

  it("rolls back and rejects with what the callback threw", async () => {
    const pg = mock()
    const thrown = new Error("no")
    const failing = open(pg).transaction(async () => {
      throw thrown
    })
    await expect(failing).rejects.toBe(thrown)
    expect(pg.log).toEqual(["BEGIN", "ROLLBACK"])
  })

  it("does not take a COMMIT for one after a failure the callback hid", async () => {
    let broken = false
    const pg = mock((sql) => {
      if (sql === "BAD") broken = true
      return broken ? Object.assign(new Error("aborted"), { code: "25P02" }) : undefined
    })
    const hiding = open(pg).transaction(async (trx) => {
      await trx.executeCompiled({ sql: "BAD", params: [] }).catch(() => {})
    })
    await expect(hiding).rejects.toBeInstanceOf(TransactionRolledBackError)
    expect(pg.log).toEqual(["BEGIN", "tx: BAD", "tx: SELECT 1", "ROLLBACK"])
  })

  it("commits when a savepoint undid the failure", async () => {
    const pg = mock((sql) => (sql === "BAD" ? new Error("bad") : undefined))
    await open(pg).transaction(async (trx) => {
      const inner = trx.transaction((sp) => sp.executeCompiled({ sql: "BAD", params: [] }))
      await inner.catch(() => {})
    })
    expect(pg.log.slice(-3)).toEqual([
      'tx: ROLLBACK TO SAVEPOINT "sumak_sp_1"',
      "tx: SELECT 1",
      "COMMIT",
    ])
  })

  it("asks for dates and timestamps as text, on the connection and in a transaction", async () => {
    const pg = mock()
    const db = open(pg)
    await db.executeCompiled(one)
    await db.transaction((trx) => trx.executeCompiled(one))
    for (const parsers of pg.parsers) {
      expect(Object.keys(parsers as object)).toEqual(["1082", "1114", "1115", "1182"])
    }
    expect(pg.parsers).toHaveLength(2)
  })

  it("runs init once, before the first statement, and again after it failed", async () => {
    const pg = mock()
    let attempts = 0
    const db = open(pg, {
      init(client) {
        if (++attempts === 1) throw new Error("not yet")
        return client.query("SET search_path TO app")
      },
    })
    await expect(db.executeCompiled(one)).rejects.toMatchObject({ cause: { message: "not yet" } })
    await db.transaction((trx) => trx.executeCompiled(one))
    await db.executeCompiled(one)
    expect(attempts).toBe(2)
    expect(pg.log).toEqual([
      "SET search_path TO app",
      "BEGIN",
      "tx: SELECT 1",
      "COMMIT",
      "SELECT 1",
    ])
  })

  it("sends nothing for an aborted signal, a timeout or a stream", async () => {
    const pg = mock()
    const db = open(pg)
    const signal = AbortSignal.abort()
    await expect(db.executeCompiled(one, { signal })).rejects.toThrow("aborted")
    await expect(db.executeCompiled(one, { timeoutMs: 50 })).rejects.toBeInstanceOf(
      UnsupportedDriverFeatureError,
    )
    const reading = async () => {
      for await (const row of db.selectFrom("users").select("id").stream()) return row
    }
    await expect(reading()).rejects.toThrow("streaming is not supported by pgliteDriver")
    expect(pg.log).toEqual([])
  })

  it("db.close() closes the client it was given", async () => {
    let closed = 0
    const pg = { ...mock(), close: () => ++closed }
    await open(pg).close()
    expect(closed).toBe(1)
    expect(pgliteDriver(mock())).not.toHaveProperty("close")
  })
})

describe("pgliteDriver on PGlite", () => {
  const days = defineSchema({
    tables: {
      days: { id: integer().primaryKey(), day: date(), at: timestamp(), list: date().array() },
    },
  })
  let pg: PGlite
  beforeAll(async () => {
    pg = await sharedPglite()
    await pg.exec("CREATE TABLE days (id int PRIMARY KEY, day date, at timestamp, list date[])")
    await pg.exec("CREATE TABLE users (id int PRIMARY KEY, name text NOT NULL)")
  })

  it("reads dates as they are stored, inside a transaction too", async () => {
    const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema: days })
    const row = {
      id: 1,
      day: "2024-02-29",
      at: new Date("2024-02-29T23:30:00.125Z"),
      list: ["2024-01-01", "2024-12-31"],
    }
    await db.insertInto("days").values(row).exec()
    expect(await db.selectFrom("days").selectAll().one()).toEqual(row)
    const inside = await db.transaction((trx) => trx.selectFrom("days").selectAll().one())
    expect(inside).toEqual(row)
  })

  it("listens to a channel by its exact name, to what is committed only", async () => {
    const db = open(pg)
    const channel = 'Pl "x"'
    const notify = (on: Pick<typeof db, "executeCompiled">, name: string, payload: string) =>
      on.executeCompiled({ sql: "SELECT pg_notify($1, $2)", params: [name, payload] })
    const listener = await db.listen(channel)
    await notify(db, channel.toLowerCase(), "another channel")
    await expect(
      db.transaction(async (trx) => {
        await notify(trx, channel, "rolled back")
        throw new Error("no")
      }),
    ).rejects.toThrow("no")
    await db.transaction(async (trx) => {
      await notify(trx, channel, "one")
      await notify(trx, channel, "two")
    })
    const seen: string[] = []
    for await (const { payload } of listener) if (seen.push(payload) === 2) break
    expect(seen).toEqual(["one", "two"])
    const channels = { sql: "SELECT pg_listening_channels()", params: [] }
    await expect.poll(() => db.executeCompiled(channels)).toEqual([])
  })

  it("a loop left inside a transaction does not wait for it", async () => {
    const db = open(pg)
    const listener = await db.listen("inside")
    await db.transaction(async () => {
      await listener.close()
    })
    expect(await db.executeCompiled({ sql: "SELECT 1 AS one", params: [] })).toEqual([{ one: 1 }])
  })

  it("a call outside the transaction waits for it", async () => {
    const db = open(pg)
    const order: string[] = []
    const inside = db.transaction(async (trx) => {
      await trx.insertInto("users").values({ id: 1, name: "Ada" }).exec()
      order.push("written")
    })
    const outside = db
      .selectFrom("users")
      .select("name")
      .many()
      .then((rows) => {
        order.push("read")
        return rows
      })
    await inside
    expect(await outside).toEqual([{ name: "Ada" }])
    expect(order).toEqual(["written", "read"])
  })
})
