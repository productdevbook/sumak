import { describe, expect, it } from "vitest"

import type { Driver } from "../../src/driver/types.ts"
import { ConnectionClosedError, TransactionClosedError } from "../../src/errors.ts"
import { mockCapabilities } from "../helpers/driver.ts"
import { rejection } from "../helpers/errors.ts"
import { recordingDriver, tick, usersDb } from "./recording-driver.ts"

const MESSAGE = "this transaction has ended; use the instance passed to the callback only inside it"

describe("a transaction's instance after the transaction ended", () => {
  it.each([false, true])(
    "refuses every call that reaches the driver, rolled back: %s",
    async (fail) => {
      const driver = recordingDriver("single")
      const db = usersDb("pg", driver)
      let t!: typeof db
      await db
        .transaction(async (tx) => {
          t = tx
          if (fail) throw new Error("no")
        })
        .catch(() => {})
      const sent = driver.sql.length
      const calls: (() => Promise<unknown>)[] = [
        () => t.selectFrom("users").select("id").many(),
        () => t.insertInto("users").values({ name: "a" }).exec(),
        () => t.transaction(async () => {}),
        () => t.executeCompiled({ sql: "SELECT 1", params: [] }),
        () => t.selectFrom("users").select("id").stream()[Symbol.asyncIterator]().next(),
      ]
      for (const call of calls) {
        const error = await call().catch((e: unknown) => e)
        expect(error).toBeInstanceOf(TransactionClosedError)
        expect((error as Error).message).toBe(MESSAGE)
      }
      expect(driver.sql).toHaveLength(sent)
      expect(t.selectFrom("users").select("id").toSQL().sql).toBe('SELECT "id" FROM "users"')
    },
  )

  it("says so also for what the driver does not support", async () => {
    const bare = (over: Parameters<typeof mockCapabilities>[1]): Driver => ({
      ...recordingDriver("single"),
      name: "mock",
      capabilities: mockCapabilities("pg", { cancel: "none", ...over }),
    })
    const trx = await usersDb("pg", bare({ savepoints: false })).startTransaction()
    await trx.commit()
    const users = trx.selectFrom("users").select("id")
    for (const call of [
      () => users.many({ timeoutMs: 5 }),
      () => trx.batch([users], { timeoutMs: 5 }),
      () => trx.savepoint("a"),
      () => trx.transaction(async () => {}),
    ]) {
      expect(await rejection(call())).toBeInstanceOf(TransactionClosedError)
    }

    let pinned!: ReturnType<typeof usersDb>
    await usersDb("pg", bare({ transactions: "none" })).connection(async (conn) => {
      pinned = conn
    })
    expect(await rejection(pinned.transaction(async () => {}))).toBeInstanceOf(
      ConnectionClosedError,
    )
  })

  it("closes a savepoint's instance while the outer transaction is open", async () => {
    const db = usersDb("pg", recordingDriver("single"))
    await db.transaction(async (trx) => {
      let sp!: typeof db
      await trx.transaction(async (inner) => {
        sp = inner
      })
      await expect(sp.selectFrom("users").select("id").many()).rejects.toThrow(MESSAGE)
      await trx.selectFrom("users").select("id").many()
    })
  })

  it("waits for statements the callback did not await, and refuses later ones", async () => {
    const driver = recordingDriver("single")
    const db = usersDb("pg", driver)
    let late: Promise<unknown> | undefined
    await db.transaction(async (trx) => {
      void trx.insertInto("users").values({ name: "a" }).exec()
      late = tick().then(() => trx.selectFrom("users").select("id").many())
      late.catch(() => {})
    })
    expect(driver.sql).toEqual(["BEGIN", 'INSERT INTO "users" ("name") VALUES ($1)', "COMMIT"])
    await expect(late).rejects.toBeInstanceOf(TransactionClosedError)
  })
})
