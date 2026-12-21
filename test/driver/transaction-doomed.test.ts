import { describe, expect, it } from "vitest"

import type { Driver } from "../../src/driver/types.ts"
import { DbError } from "../../src/errors.ts"
import type { SQLDialect } from "../../src/types.ts"
import { mockDriver } from "../helpers/driver.ts"
import { clientError, rejection } from "../helpers/errors.ts"
import { usersDb } from "./recording-driver.ts"

/** Its first UPDATE fails with `cause`; `failRollback` makes ROLLBACK fail as well. */
function setup(
  dialect: SQLDialect,
  cause: Error,
  how: { pooled?: boolean; failRollback?: boolean },
) {
  const sent: string[] = []
  const send = async (sql: string): Promise<void> => {
    sent.push(sql)
    if (sql.startsWith("UPDATE")) throw cause
    if (how.failRollback && sql.startsWith("ROLLBACK")) throw new Error("no transaction")
  }
  const single: Driver = mockDriver(dialect, {
    connection: "single" as const,
    async query(sql: string) {
      await send(sql)
      return []
    },
    async execute(sql: string) {
      await send(sql)
      return { affected: 1 }
    },
  })
  if (!how.pooled) return { db: usersDb(dialect, single), sent }
  const pool = mockDriver(dialect, {
    connection: "pooled",
    query: single.query,
    execute: single.execute,
    async transaction(fn) {
      sent.push("BEGIN")
      try {
        const value = await fn(single)
        sent.push("COMMIT")
        return value
      } catch (error) {
        sent.push("ROLLBACK")
        throw error
      }
    },
  })
  return { db: usersDb(dialect, pool), sent }
}

const ended: [string, SQLDialect, Error, string][] = [
  ["PostgreSQL 40P01", "pg", clientError("deadlock detected", { code: "40P01" }), "deadlock"],
  ["PostgreSQL 40001", "pg", clientError("no", { code: "40001" }), "serialization"],
  ["MySQL 1213", "mysql", clientError("Deadlock found", { errno: 1213 }), "deadlock"],
  ["MySQL 1205", "mysql", clientError("Lock wait timeout", { errno: 1205 }), "timeout"],
  ["SQL Server 1205", "mssql", clientError("deadlocked", { number: 1205 }), "deadlock"],
  ["SQL Server 3960", "mssql", clientError("conflict", { number: 3960 }), "serialization"],
  [
    "SQLITE_BUSY_SNAPSHOT",
    "sqlite",
    clientError("database is locked", { code: "SQLITE_BUSY_SNAPSHOT" }),
    "serialization",
  ],
]
const drivers = [
  ["a single connection", false],
  ["Driver.transaction()", true],
] as const

type Db = ReturnType<typeof setup>["db"]
const update = (db: Db) => db.update("users").set({ name: "b" }).allRows().exec()
const insert = (db: Db) => db.insertInto("users").values({ name: "a" }).exec()
const verbs = (sent: string[]) => sent.map((sql) => sql.split(" ")[0])

describe.each(drivers)("a transaction the server ended, through %s", (_name, pooled) => {
  it.each(ended)(
    "%s: a caught error still rejects it, and nothing more is sent",
    async (_code, dialect, cause, kind) => {
      const { db, sent } = setup(dialect, cause, { pooled })
      let caught: unknown
      let refused: unknown
      const error = await rejection(
        db.transaction(async (trx) => {
          await insert(trx)
          caught = await rejection(update(trx))
          refused = await rejection(insert(trx))
          return "fine"
        }),
      )
      expect(error).toBeInstanceOf(DbError)
      expect(error).toMatchObject({ kind, cause })
      expect(caught).toBe(error)
      expect(refused).toBe(error)
      expect(verbs(sent)).toEqual([sent[0]!.split(" ")[0], "INSERT", "UPDATE", "ROLLBACK"])
    },
  )

  it("rejects with it also when the callback throws something else", async () => {
    const { db } = setup("mysql", clientError("Deadlock found", { errno: 1213 }), { pooled })
    const error = await rejection(
      db.transaction(async (trx) => {
        await update(trx).catch(() => {})
        throw new Error("mine")
      }),
    )
    expect(error).toMatchObject({ kind: "deadlock" })
  })

  it("commits after an error that leaves the transaction open", async () => {
    const { db, sent } = setup("mysql", clientError("dup", { errno: 1062 }), { pooled })
    await db.transaction(async (trx) => {
      await update(trx).catch(() => {})
      await insert(trx)
    })
    expect(verbs(sent).slice(1)).toEqual(["UPDATE", "INSERT", "COMMIT"])
  })
})

describe("a transaction the server ended", () => {
  const deadlock = () => clientError("Deadlock found", { errno: 1213 })

  it("says nothing about the ROLLBACK that failed after it", async () => {
    const { db, sent } = setup("mysql", deadlock(), { failRollback: true })
    const error = await rejection(db.transaction(update))
    expect(error).toMatchObject({ kind: "deadlock" })
    expect(error).not.toHaveProperty("rollbackError")
    expect(sent.at(-1)).toBe("ROLLBACK")
  })

  it("sends no ROLLBACK TO for the savepoint it happened in, and ends the outer block", async () => {
    const { db, sent } = setup("mysql", deadlock(), {})
    const error = await rejection(
      db.transaction(async (trx) => {
        await trx.transaction(update).catch(() => {})
        await insert(trx).catch(() => {})
      }),
    )
    expect(error).toMatchObject({ kind: "deadlock" })
    expect(sent).toEqual([
      "START TRANSACTION",
      expect.stringMatching(/^SAVEPOINT/),
      expect.stringMatching(/^UPDATE/),
      "ROLLBACK",
    ])
  })
})
