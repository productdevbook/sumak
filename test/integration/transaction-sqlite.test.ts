import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { liveSqliteDialect } from "../helpers/live-server.ts"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
) => BetterSqlite3Database & { close(): void }

const schema = defineSchema({
  tables: { txs_users: { id: integer().primaryKey(), name: text().notNull() } },
})
const open = (raw: BetterSqlite3Database) =>
  sumak({ dialect: liveSqliteDialect(), driver: betterSqlite3Driver(raw), schema })

let raw: BetterSqlite3Database & { close(): void }
let db: ReturnType<typeof open>

beforeEach(() => {
  raw = new Database(":memory:")
  raw.exec("CREATE TABLE txs_users (id INTEGER PRIMARY KEY, name TEXT NOT NULL)")
  db = open(raw)
})

afterEach(() => {
  raw.close()
})

const add = (on: typeof db, id: number, name: string) =>
  on.insertInto("txs_users").values({ id, name }).exec()
const names = async () =>
  (await db.selectFrom("txs_users").select("name").many()).map((r) => r.name)
const pause = () => new Promise((resolve) => setTimeout(resolve, 5))

describe("db.transaction() on better-sqlite3", () => {
  it("keeps the outer insert when an inner block throws and is caught", async () => {
    await db.transaction(async (trx) => {
      await add(trx, 1, "outer")
      await trx
        .transaction(async (sp) => {
          await add(sp, 2, "inner")
          throw new Error("inner")
        })
        .catch(() => {})
    })
    expect(await names()).toEqual(["outer"])
  })

  it("loses both inserts when the outer block throws after the inner one succeeded", async () => {
    await expect(
      db.transaction(async (trx) => {
        await add(trx, 1, "outer")
        await trx.transaction((sp) => add(sp, 2, "inner"))
        throw new Error("outer")
      }),
    ).rejects.toThrow("outer")
    expect(await names()).toEqual([])
  })

  it("commits two concurrent transactions, one after the other", async () => {
    const order: string[] = []
    const run = (id: number) =>
      db.transaction(async (trx) => {
        order.push(`start ${id}`)
        await pause()
        await add(trx, id, `t${id}`)
        order.push(`end ${id}`)
      })
    await Promise.all([run(1), run(2)])
    expect(order).toEqual(["start 1", "end 1", "start 2", "end 2"])
    expect(await names()).toEqual(["t1", "t2"])
  })

  it("keeps an outside insert started while a transaction that rolls back is open", async () => {
    let outside: Promise<unknown> | undefined
    await db
      .transaction(async (trx) => {
        await add(trx, 1, "lost")
        outside = add(db, 2, "kept")
        await pause()
        throw new Error("no")
      })
      .catch(() => {})
    await outside
    expect(await names()).toEqual(["kept"])
  })

  it("db.close() closes the database", async () => {
    await add(db, 1, "a")
    await db.close()
    expect(() => raw.exec("SELECT 1")).toThrow(/not open/)
    await expect(names()).rejects.toThrow("closed by db.close()")
  })

  it("afterCommit() sees the committed rows, afterRollback() the undone ones gone", async () => {
    const seen: string[][] = []
    const look = async () => void seen.push(await names())
    await db.transaction(async (trx) => {
      trx.afterCommit(look)
      await add(trx, 1, "kept")
      await trx
        .transaction(async (sp) => {
          sp.afterCommit(look)
          throw new Error("inner")
        })
        .catch(() => {})
    })
    await db
      .transaction(async (trx) => {
        trx.afterRollback(look)
        await add(trx, 2, "lost")
        throw new Error("no")
      })
      .catch(() => {})
    expect(seen).toEqual([["kept"], ["kept"]])
  })

  it("a controlled transaction keeps what it committed and loses what it did not", async () => {
    const kept = await db.startTransaction()
    await add(kept, 1, "kept")
    await kept.savepoint("one")
    await add(kept, 2, "undone")
    await kept.rollbackTo("one")
    await kept.release("one")
    await kept.commit()
    {
      await using open = await db.startTransaction()
      await add(open, 3, "open")
    }
    expect(await names()).toEqual(["kept"])
  })

  it("commits after a stream the callback left open", async () => {
    await db.transaction(async (trx) => {
      await add(trx, 1, "a")
      await add(trx, 2, "b")
      await trx.selectFrom("txs_users").select("name").stream()[Symbol.asyncIterator]().next()
    })
    expect(await names()).toEqual(["a", "b"])
  })
})
