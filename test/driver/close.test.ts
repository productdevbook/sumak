import { describe, expect, it } from "vitest"

import type { Driver } from "../../src/driver/types.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { mssqlDriver } from "../../src/drivers/mssql.ts"
import { mysql2Driver } from "../../src/drivers/mysql2.ts"
import { pgDriver } from "../../src/drivers/pg.ts"
import { ConnectionClosedError, TransactionCloseError } from "../../src/errors.ts"
import { rejection } from "../helpers/errors.ts"
import { recordingDriver, tick, usersDb } from "./recording-driver.ts"

const CLOSED = "this database has been closed by db.close()"

function setup(connection: "single" | "pooled" = "single") {
  let closes = 0
  const driver: Driver & { sql: string[] } = Object.assign(recordingDriver(connection), {
    close: async () => void closes++,
  })
  return { db: usersDb("pg", driver), driver, closes: () => closes }
}

type Db = ReturnType<typeof setup>["db"]
const read = (db: Db) => db.selectFrom("users").select("id").many()

async function expectClosed(run: Promise<unknown>): Promise<void> {
  const error = await rejection(run)
  expect(error).toBeInstanceOf(ConnectionClosedError)
  expect(error).toMatchObject({ code: "SUMAK_CONNECTION_CLOSED", message: CLOSED })
}

describe("db.close()", () => {
  it("closes the driver once and returns the same promise again", async () => {
    const { db, closes } = setup()
    const first = db.close()
    expect(db.close()).toBe(first)
    expect(db.use().close()).toBe(first)
    await first
    await db.close()
    expect(closes()).toBe(1)
  })

  it.each(["single", "pooled"] as const)(
    "every instance on a %s driver then rejects without reaching it",
    async (connection) => {
      const { db, driver } = setup(connection)
      const compiled = db.selectFrom("users").select("id").toCompiled()
      await db.close()
      for (const on of [db, db.use(), db.withSchema("app"), usersDb("pg", driver)]) {
        await expectClosed(read(on))
        await expectClosed(on.insertInto("users").values({ name: "a" }).exec())
        await expectClosed(on.transaction(async () => {}))
        await expectClosed(on.startTransaction())
        await expectClosed(on.connection(async () => {}))
        await expectClosed(on.executeCompiled({ sql: "SELECT 1", params: [] }))
      }
      await expectClosed(compiled.many({}))
      expect(driver.sql).toEqual([])
      expect(db.selectFrom("users").select("id").toSQL().sql).toBe('SELECT "id" FROM "users"')
    },
  )

  it("rejects a statement of an open transaction, and still ends the transaction", async () => {
    const { db, driver } = setup()
    await expectClosed(
      db.transaction(async (trx) => {
        await db.close()
        await read(trx)
      }),
    )
    expect(driver.sql).toEqual(["BEGIN", "ROLLBACK"])
  })

  it("rolls back a controlled transaction that commits after it", async () => {
    const { db, driver } = setup()
    const trx = await db.startTransaction()
    await db.close()
    await expectClosed(trx.commit())
    expect(driver.sql).toEqual(["BEGIN", "ROLLBACK"])
  })

  it("rejects what waited for the only connection", async () => {
    const { db, driver } = setup()
    let waiting: Promise<void> | undefined
    await db.transaction(async () => {
      waiting = expectClosed(read(db))
      await tick()
      await db.close()
    })
    await waiting
    expect(driver.sql).toEqual(["BEGIN", "COMMIT"])
  })

  it("rejects on the instance of a transaction and of db.connection()", async () => {
    const { db, closes } = setup()
    const refused = async (on: Db): Promise<void> => {
      const error = await rejection(on.close())
      expect(error).toBeInstanceOf(TransactionCloseError)
      expect(error).toMatchObject({
        code: "SUMAK_TX_CLOSE",
        message:
          "a transaction-scoped instance cannot close the driver; close the instance sumak() returned",
      })
    }
    await db.transaction(async (trx) => {
      await refused(trx)
      await trx.transaction(refused)
    })
    await db.connection(refused)
    const trx = await db.startTransaction()
    await refused(trx)
    await trx.rollback()
    expect(closes()).toBe(0)
    await read(db)
  })

  it("runs at the end of an await using block", async () => {
    const { driver, closes } = setup()
    {
      await using db = usersDb("pg", driver)
      await read(db)
      expect(closes()).toBe(0)
    }
    expect(closes()).toBe(1)
  })

  it("rejects with the client's error, and works without a driver or its close()", async () => {
    const failing = Object.assign(recordingDriver("single"), {
      close: () => Promise.reject(new Error("already ended")),
    })
    expect(await rejection(usersDb("pg", failing).close())).toMatchObject({
      message: "already ended",
    })
    const bare = usersDb("pg", recordingDriver("single"))
    await bare.close()
    await expectClosed(read(bare))
    await usersDb("pg", undefined as never).close()
  })
})

describe("close() of the shipped drivers", () => {
  const client = (close: "end" | "close", extra: object = {}) => {
    const calls: string[] = []
    return { calls, client: { ...extra, [close]: async () => void calls.push(close) } as never }
  }
  const query = async () => ({ rows: [], rowCount: 0 })

  it.each([
    ["pgDriver(pool)", pgDriver, client("end", { query, connect: query })],
    ["pgDriver(client)", pgDriver, client("end", { query })],
    ["mysql2Driver(pool)", mysql2Driver, client("end", { query, getConnection: query })],
    ["mysql2Driver(connection)", mysql2Driver, client("end", { query })],
    ["mssqlDriver(pool)", mssqlDriver, client("close", { request: query, transaction: query })],
    [
      "betterSqlite3Driver(db)",
      betterSqlite3Driver,
      client("close", { prepare: query, exec: query }),
    ],
  ] as const)("%s closes its client", async (_name, make, given) => {
    const driver: Driver = make(given.client)
    await driver.close!()
    expect(given.calls).toHaveLength(1)
  })

  it("is absent when the client cannot close", () => {
    expect(pgDriver({ query } as never).close).toBeUndefined()
    expect(mysql2Driver({ query } as never).close).toBeUndefined()
    expect(mssqlDriver({ request: query } as never).close).toBeUndefined()
    expect(betterSqlite3Driver({ prepare: query, exec: query } as never).close).toBeUndefined()
  })

  it("is not on the driver of a transaction or a pinned connection", async () => {
    const connection = { query, release: () => {} }
    const driver = pgDriver({ query, connect: async () => connection, end: query } as never)
    await driver.transaction!(async (tx) => expect(tx.close).toBeUndefined(), {})
    await driver.pin!(async (conn) => expect(conn.close).toBeUndefined(), {})
  })
})
