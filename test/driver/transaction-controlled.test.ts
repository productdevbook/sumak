import { describe, expect, it } from "vitest"

import type { QueryEvent } from "../../src/driver/types.ts"
import { pgDriver } from "../../src/drivers/pg.ts"
import {
  InvalidArgumentError,
  QueryTimeoutError,
  SumakError,
  TransactionClosedError,
} from "../../src/errors.ts"
import type { SQLDialect } from "../../src/types.ts"
import { clientError, rejection } from "../helpers/errors.ts"
import { mockPgPool, recordingDriver, tick, usersDb } from "./recording-driver.ts"

type Db = ReturnType<typeof usersDb>

const add = (db: Db) => db.insertInto("users").values({ name: "a" }).exec()
const verbs = (sent: string[]) => sent.map((sql) => sql.split(" ")[0])

function setup(dialect: SQLDialect = "pg", failOn?: (sql: string) => boolean) {
  const driver = recordingDriver("single", failOn)
  const events: QueryEvent[] = []
  return { db: usersDb(dialect, driver, (e) => events.push(e)), sent: driver.sql, events }
}

describe("db.startTransaction()", () => {
  it("commits, and then refuses every call", async () => {
    const { db, sent } = setup()
    const trx = await db.startTransaction({ isolation: "SERIALIZABLE" })
    await add(trx)
    expect(verbs(sent)).toEqual(["BEGIN", "INSERT"])
    await trx.commit()
    expect(sent[0]).toBe("BEGIN ISOLATION LEVEL SERIALIZABLE")
    expect(verbs(sent)).toEqual(["BEGIN", "INSERT", "COMMIT"])
    for (const late of [
      () => add(trx),
      () => trx.commit(),
      () => trx.rollback(),
      () => trx.savepoint("a"),
      () => trx.transaction(async () => {}),
    ]) {
      expect(await rejection(late())).toBeInstanceOf(TransactionClosedError)
    }
    await trx[Symbol.asyncDispose]()
    expect(sent).toHaveLength(3)
  })

  it("rolls back, and then refuses every call", async () => {
    const { db, sent, events } = setup()
    const trx = await db.startTransaction()
    await add(trx)
    await trx.rollback()
    expect(verbs(sent)).toEqual(["BEGIN", "INSERT", "ROLLBACK"])
    expect(events.at(-1)).toMatchObject({
      txPhase: "rollback",
      error: { code: "SUMAK_TX_ROLLED_BACK" },
    })
    for (const late of [() => add(trx), () => trx.commit(), () => trx.rollback()]) {
      expect(await rejection(late())).toBeInstanceOf(TransactionClosedError)
    }
    expect(verbs(sent)).toEqual(["BEGIN", "INSERT", "ROLLBACK"])
  })

  it("rolls back at the end of an await using block that did neither", async () => {
    const { db, sent } = setup()
    {
      await using trx = await db.startTransaction()
      await add(trx)
    }
    expect(verbs(sent)).toEqual(["BEGIN", "INSERT", "ROLLBACK"])
  })

  it("keeps the error of the block when the ROLLBACK at its end fails", async () => {
    const { db } = setup("pg", (sql) => sql === "ROLLBACK")
    const error = await rejection(
      (async () => {
        await using trx = await db.startTransaction()
        await add(trx)
        throw new Error("mine")
      })(),
    )
    expect(error).toMatchObject({ message: "mine" })
  })

  it("commit() rejects when COMMIT fails, rollback() when ROLLBACK fails", async () => {
    const refused = setup("pg", (sql) => sql === "COMMIT")
    const one = await refused.db.startTransaction()
    expect(await rejection(one.commit())).toMatchObject({ cause: { message: "mock fail: COMMIT" } })

    const lost = setup("pg", (sql) => sql === "ROLLBACK")
    const two = await lost.db.startTransaction()
    expect(await rejection(two.rollback())).toMatchObject({
      cause: { message: "mock fail: ROLLBACK" },
    })
  })

  it("rejects when BEGIN fails", async () => {
    const { db } = setup("pg", (sql) => sql === "BEGIN")
    expect(await rejection(db.startTransaction())).toMatchObject({
      sql: "BEGIN",
      cause: { message: "mock fail: BEGIN" },
    })
  })

  it("works through Driver.transaction() and gives the connection back", async () => {
    const pool = mockPgPool()
    const db = usersDb("pg", pgDriver(pool as never))
    const trx = await db.startTransaction()
    await add(trx)
    expect(pool.clients[0]!.released).toEqual([])
    await trx.commit()
    expect(verbs(pool.sql())).toEqual(["BEGIN", "INSERT", "COMMIT"])
    expect(pool.clients[0]!.released).toEqual([undefined])
  })

  it("works on a pinned connection", async () => {
    const { db, sent } = setup()
    await db.connection(async (conn) => {
      const trx = await conn.startTransaction()
      await add(trx)
      await trx.commit()
    })
    expect(verbs(sent)).toEqual(["BEGIN", "INSERT", "COMMIT"])
  })

  it("rolls back on a signal and rejects with AbortError from then on", async () => {
    const { db, sent } = setup()
    const controller = new AbortController()
    const trx = await db.startTransaction({ signal: controller.signal })
    controller.abort()
    await tick()
    expect(sent).toEqual(["BEGIN", "ROLLBACK"])
    expect(await rejection(trx.commit())).toMatchObject({ name: "AbortError" })
    expect(await rejection(add(trx))).toMatchObject({ name: "AbortError" })
    await trx[Symbol.asyncDispose]()
  })

  it("rolls back when timeoutMs is over", async () => {
    const { db, sent } = setup()
    const trx = await db.startTransaction({ timeoutMs: 20 })
    await tick(60)
    expect(sent.at(-1)).toBe("ROLLBACK")
    expect(await rejection(trx.commit())).toBeInstanceOf(QueryTimeoutError)
  })

  it("a transaction the server ended: commit() rejects with its error, rollback() resolves", async () => {
    const deadlock = clientError("deadlock detected", { code: "40P01" })
    for (const end of ["commit", "rollback"] as const) {
      const driver = recordingDriver("single")
      const { execute } = driver
      driver.execute = async (sql, params) => {
        const result = await execute(sql, params)
        if (sql.startsWith("INSERT")) throw deadlock
        return result
      }
      const trx = await usersDb("pg", driver).startTransaction()
      await rejection(add(trx))
      if (end === "commit") {
        expect(await rejection(trx.commit())).toMatchObject({ kind: "deadlock" })
      } else await trx.rollback()
      expect(verbs(driver.sql)).toEqual(["BEGIN", "INSERT", "ROLLBACK"])
    }
  })

  it("runs the callbacks before commit() and rollback() resolve", async () => {
    const { db } = setup()
    const log: string[] = []
    const kept = await db.startTransaction()
    kept.afterCommit(() => log.push("committed"))
    await kept.commit()
    const undone = await db.startTransaction()
    undone.afterRollback(() => log.push("rolled back"))
    await undone.rollback()
    expect(log).toEqual(["committed", "rolled back"])
  })

  it("refuses retry, and a call inside a transaction", async () => {
    const { db, sent } = setup()
    const retried = db.startTransaction({ retry: { attempts: 2 } } as never)
    expect(await rejection(retried)).toBeInstanceOf(InvalidArgumentError)
    expect(sent).toEqual([])
    const nested = await rejection(db.transaction((trx) => trx.startTransaction()))
    expect(nested).toBeInstanceOf(InvalidArgumentError)
  })
})

describe("savepoints of a controlled transaction", () => {
  const cases: [SQLDialect, string[]][] = [
    ["pg", ['SAVEPOINT "a"', 'ROLLBACK TO SAVEPOINT "a"', 'RELEASE SAVEPOINT "a"']],
    ["mysql", ["SAVEPOINT `a`", "ROLLBACK TO SAVEPOINT `a`", "RELEASE SAVEPOINT `a`"]],
    ["sqlite", ['SAVEPOINT "a"', 'ROLLBACK TO SAVEPOINT "a"', 'RELEASE SAVEPOINT "a"']],
    ["mssql", ["SAVE TRANSACTION [a]", "ROLLBACK TRANSACTION [a]"]],
  ]
  it.each(cases)("%s", async (dialect, statements) => {
    const { db, sent, events } = setup(dialect)
    const trx = await db.startTransaction()
    await trx.savepoint("a")
    await trx.rollbackTo("a")
    await trx.release("a")
    await trx.commit()
    expect(sent.slice(1, -1)).toEqual(statements)
    const { id } = events[0]!
    for (const event of events) expect(event).toMatchObject({ txId: id, depth: 1 })
  })

  it("refuses a name that is no plain identifier or one of sumak's own", async () => {
    const { db, sent } = setup()
    const trx = await db.startTransaction()
    for (const name of ["", "1a", "a b", 'a"; DROP TABLE users; --', "sumak_sp_1", "SUMAK_SP_x"]) {
      for (const method of ["savepoint", "rollbackTo", "release"] as const) {
        expect(await rejection(trx[method](name))).toBeInstanceOf(InvalidArgumentError)
      }
    }
    expect(sent).toEqual(["BEGIN"])
    await trx.rollback()
  })

  it("rollbackTo() drops afterCommit and runs afterRollback registered since the savepoint", async () => {
    const { db } = setup()
    const log: string[] = []
    const note = (text: string) => () => log.push(text)
    const trx = await db.startTransaction()
    trx.afterCommit(note("before"))
    await trx.savepoint("a")
    trx.afterCommit(note("dropped"))
    trx.afterRollback(note("undone"))
    await trx.savepoint("b")
    trx.afterCommit(note("dropped too"))
    await trx.rollbackTo("a")
    expect(log).toEqual(["undone"])
    trx.afterCommit(note("after"))
    await trx.commit()
    expect(log).toEqual(["undone", "before", "after"])
  })

  it("rollbackTo() undoes a statement given up on since the savepoint, not one before it", async () => {
    for (const before of [false, true]) {
      const driver = recordingDriver("single")
      const { query } = driver
      const controller = new AbortController()
      driver.query = async (sql, params) => {
        await query(sql, params)
        controller.abort()
        throw new Error("cancelled")
      }
      const trx = await usersDb("pg", driver).startTransaction()
      const giveUp = async () => {
        const read = trx.selectFrom("users").select("id").many({ signal: controller.signal })
        expect(await rejection(read)).toMatchObject({ name: "AbortError" })
      }
      if (before) await giveUp()
      await trx.savepoint("a")
      if (!before) await giveUp()
      await trx.rollbackTo("a")
      if (before) expect(await rejection(trx.commit())).toMatchObject({ name: "AbortError" })
      else await trx.commit()
      expect(driver.sql.at(-1)).toBe(before ? "ROLLBACK" : "COMMIT")
    }
  })

  it("reports the database's refusal of a savepoint it does not know", async () => {
    const { db } = setup("pg", (sql) => sql.startsWith("ROLLBACK TO"))
    const trx = await db.startTransaction()
    expect(await rejection(trx.rollbackTo("missing"))).toBeInstanceOf(SumakError)
    await trx.rollback()
  })
})
