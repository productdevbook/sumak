import { describe, expect, it } from "vitest"

import type { QueryEvent } from "../../src/driver/types.ts"
import { recordingDriver, tick, usersDb } from "./recording-driver.ts"

const INSERT = 'INSERT INTO "users" ("name") VALUES ($1)'
const SELECT = 'SELECT "id" FROM "users"'

describe("a single-connection driver", () => {
  it("runs concurrent transactions one after the other, across instances, one event id each", async () => {
    const driver = recordingDriver("single")
    const events: QueryEvent[] = []
    const a = usersDb("pg", driver, (e) => events.push(e))
    const b = usersDb("pg", driver, (e) => events.push(e))
    await Promise.all(
      [a, b].map((db) =>
        db.transaction(async (trx) => {
          await tick()
          await trx.insertInto("users").values({ name: "x" }).exec()
        }),
      ),
    )
    expect(driver.sql).toEqual(["BEGIN", INSERT, "COMMIT", "BEGIN", INSERT, "COMMIT"])
    const ids = (phase: string) =>
      events.filter((e) => e.kind === "transaction" && e.phase === phase).map((e) => e.id)
    expect(new Set(ids("start")).size).toBe(2)
    expect(ids("end")).toEqual(ids("start"))
  })

  it("makes an outside call wait for COMMIT or ROLLBACK", async () => {
    const driver = recordingDriver("single")
    const db = usersDb("pg", driver)
    let outside: Promise<unknown> | undefined
    await db
      .transaction(async (trx) => {
        outside = db.selectFrom("users").select("id").many()
        await tick()
        await trx.insertInto("users").values({ name: "x" }).exec()
        throw new Error("no")
      })
      .catch(() => {})
    await outside
    expect(driver.sql).toEqual(["BEGIN", INSERT, "ROLLBACK", SELECT])
  })

  it("lets a waiting call give up on its signal", async () => {
    const driver = recordingDriver("single")
    const db = usersDb("pg", driver)
    const ctrl = new AbortController()
    await db.transaction(async () => {
      const waiting = db.selectFrom("users").select("id").many({ signal: ctrl.signal })
      ctrl.abort()
      await expect(waiting).rejects.toMatchObject({ name: "AbortError" })
    })
    expect(driver.sql).toEqual(["BEGIN", "COMMIT"])
  })

  it("sends the statements of one transaction one at a time, in call order", async () => {
    let running = 0
    let most = 0
    const inner = recordingDriver("single")
    const db = usersDb("pg", {
      ...inner,
      async execute(sql, params) {
        most = Math.max(most, ++running)
        await tick(1)
        running--
        return inner.execute(sql, params)
      },
    })
    await db.transaction(async (trx) => {
      await Promise.all([
        trx.insertInto("users").values({ name: "a" }).exec(),
        trx.deleteFrom("users").allRows().exec(),
      ])
    })
    expect(most).toBe(1)
    expect(inner.sql).toEqual(["BEGIN", INSERT, 'DELETE FROM "users"', "COMMIT"])
  })

  it("allows a statement inside a stream of the same transaction and closes an abandoned one", async () => {
    let closed = 0
    const inner = recordingDriver("single")
    const db = usersDb("pg", {
      ...inner,
      async *stream() {
        try {
          yield { id: 1 }
          yield { id: 2 }
        } finally {
          closed++
        }
      },
    })
    await db.transaction(async (trx) => {
      for await (const _ of trx.selectFrom("users").select("id").stream()) {
        await trx.insertInto("users").values({ name: "a" }).exec()
      }
      const abandoned = trx.selectFrom("users").select("id").stream()[Symbol.asyncIterator]()
      await abandoned.next()
    })
    expect(inner.sql).toEqual(["BEGIN", INSERT, INSERT, "COMMIT"])
    expect(closed).toBe(2)
  })
})
