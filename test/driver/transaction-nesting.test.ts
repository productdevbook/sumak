import { describe, expect, it } from "vitest"

import type { QueryEvent } from "../../src/driver/types.ts"
import { SumakError } from "../../src/errors.ts"
import type { SQLDialect } from "../../src/types.ts"
import { recordingDriver, usersDb } from "./recording-driver.ts"

const statements: Record<SQLDialect, { resolved: string[]; rejected: string[] }> = {
  pg: {
    resolved: ['SAVEPOINT "sumak_sp_1"', 'RELEASE SAVEPOINT "sumak_sp_1"'],
    rejected: ['SAVEPOINT "sumak_sp_1"', 'ROLLBACK TO SAVEPOINT "sumak_sp_1"'],
  },
  mysql: {
    resolved: ["SAVEPOINT `sumak_sp_1`", "RELEASE SAVEPOINT `sumak_sp_1`"],
    rejected: ["SAVEPOINT `sumak_sp_1`", "ROLLBACK TO SAVEPOINT `sumak_sp_1`"],
  },
  sqlite: {
    resolved: ['SAVEPOINT "sumak_sp_1"', 'RELEASE SAVEPOINT "sumak_sp_1"'],
    rejected: ['SAVEPOINT "sumak_sp_1"', 'ROLLBACK TO SAVEPOINT "sumak_sp_1"'],
  },
  mssql: {
    resolved: ["SAVE TRANSACTION [sumak_sp_1]"],
    rejected: ["SAVE TRANSACTION [sumak_sp_1]", "ROLLBACK TRANSACTION [sumak_sp_1]"],
  },
}

describe("a nested transaction is a savepoint", () => {
  it.each(Object.keys(statements) as SQLDialect[])("%s", async (dialect) => {
    const driver = recordingDriver("single")
    await usersDb(dialect, driver).transaction(async (trx) => {
      await trx.transaction(async () => {})
      await trx
        .transaction(async () => {
          throw new Error("inner")
        })
        .catch(() => {})
    })
    expect(driver.sql.slice(1, -1)).toEqual([
      ...statements[dialect].resolved,
      ...statements[dialect].rejected,
    ])
  })

  it("names the savepoint after the depth and queues siblings", async () => {
    const driver = recordingDriver("single")
    await usersDb("pg", driver).transaction(async (trx) => {
      await trx.transaction(async (sp) => sp.transaction(async () => {}))
      await Promise.all([trx.transaction(async () => {}), trx.transaction(async () => {})])
    })
    expect(driver.sql).toEqual([
      "BEGIN",
      'SAVEPOINT "sumak_sp_1"',
      'SAVEPOINT "sumak_sp_2"',
      'RELEASE SAVEPOINT "sumak_sp_2"',
      'RELEASE SAVEPOINT "sumak_sp_1"',
      'SAVEPOINT "sumak_sp_1"',
      'RELEASE SAVEPOINT "sumak_sp_1"',
      'SAVEPOINT "sumak_sp_1"',
      'RELEASE SAVEPOINT "sumak_sp_1"',
      "COMMIT",
    ])
  })

  it("uses the connection of a driver with transaction()", async () => {
    const inner = recordingDriver()
    const outer = recordingDriver()
    await usersDb("pg", { ...outer, transaction: (fn) => fn(inner) }).transaction((trx) =>
      trx.transaction(async (sp) => {
        await sp.insertInto("users").values({ name: "a" }).exec()
      }),
    )
    expect(outer.sql).toEqual([])
    expect(inner.sql).toEqual([
      'SAVEPOINT "sumak_sp_1"',
      'INSERT INTO "users" ("name") VALUES ($1)',
      'RELEASE SAVEPOINT "sumak_sp_1"',
    ])
  })

  it.each([{ readOnly: true }, { signal: new AbortController().signal }])(
    "refuses options, %o",
    async (options) => {
      const driver = recordingDriver("single")
      const error = await usersDb("pg", driver)
        .transaction((trx) => trx.transaction(async () => {}, options))
        .catch((e: unknown) => e)
      expect(error).toBeInstanceOf(SumakError)
      expect((error as Error).message).toBe(
        "a nested transaction is a savepoint and takes no options; set them on the outermost db.transaction()",
      )
      expect(driver.sql).toEqual(["BEGIN", "ROLLBACK"])
    },
  )

  it("emits no transaction event at depth 1, only execute events for the savepoint", async () => {
    const events: QueryEvent[] = []
    const db = usersDb("pg", recordingDriver("single"), (e) => events.push(e))
    await db.transaction((trx) => trx.transaction(async () => {}))
    expect(events.map((e) => [e.kind, e.phase, e.sql])).toEqual([
      ["transaction", "start", "BEGIN"],
      ["execute", "start", 'SAVEPOINT "sumak_sp_1"'],
      ["execute", "end", 'SAVEPOINT "sumak_sp_1"'],
      ["execute", "start", 'RELEASE SAVEPOINT "sumak_sp_1"'],
      ["execute", "end", 'RELEASE SAVEPOINT "sumak_sp_1"'],
      ["transaction", "end", "COMMIT"],
    ])
  })

  it("rolls the whole transaction back when ROLLBACK TO fails, even if the callback recovers", async () => {
    const driver = recordingDriver("single", (sql) => sql.startsWith("ROLLBACK TO"))
    const inner = new Error("inner")
    await expect(
      usersDb("pg", driver).transaction(async (trx) => {
        await trx
          .transaction(async () => {
            throw inner
          })
          .catch(() => {})
      }),
    ).rejects.toBe(inner)
    expect(driver.sql.at(-1)).toBe("ROLLBACK")
    expect(driver.sql).not.toContain("COMMIT")
  })
})
