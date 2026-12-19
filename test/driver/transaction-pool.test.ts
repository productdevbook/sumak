import { describe, expect, it } from "vitest"

import { TransactionNotSupportedError } from "../../src/errors.ts"
import { recordingDriver, usersDb } from "./recording-driver.ts"

describe("db.transaction() without Driver.transaction()", () => {
  it.each([undefined, "pooled"] as const)(
    "refuses a driver with connection: %s before sending anything",
    async (connection) => {
      const driver = recordingDriver(connection)
      const error = await usersDb("pg", driver)
        .transaction(async (trx) => {
          await trx.insertInto("users").values({ name: "a" }).exec()
        })
        .catch((e: unknown) => e)
      expect(error).toBeInstanceOf(TransactionNotSupportedError)
      expect((error as Error).message).toBe(
        'this driver may run statements on several connections; implement Driver.transaction() or declare connection: "single"',
      )
      expect(driver.sql).toEqual([])
    },
  )

  it('sends BEGIN, the statements and COMMIT itself with connection: "single"', async () => {
    const driver = recordingDriver("single")
    await usersDb("pg", driver).transaction(async (trx) => {
      await trx.insertInto("users").values({ name: "a" }).exec()
      await trx.selectFrom("users").select("id").many()
    })
    expect(driver.sql).toEqual([
      "BEGIN",
      'INSERT INTO "users" ("name") VALUES ($1)',
      'SELECT "id" FROM "users"',
      "COMMIT",
    ])
  })
})
