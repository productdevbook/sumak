import { describe, expect, it } from "vitest"

import { MissingDriverError } from "../../src/driver/execute.ts"
import { pgDriver } from "../../src/drivers/pg.ts"
import { ConnectionClosedError, SumakError } from "../../src/errors.ts"
import { mockPgPool, recordingDriver, tick, usersDb } from "./recording-driver.ts"

describe("db.connection()", () => {
  it("sends every statement, a transaction included, to one client and releases it", async () => {
    const pool = mockPgPool()
    const db = usersDb("pg", pgDriver(pool))
    await db.connection(async (conn) => {
      await conn.insertInto("users").values({ name: "a" }).exec()
      await conn.transaction(async (trx) => {
        await trx.selectFrom("users").select("id").many()
      })
      await conn.connection(async (same) => {
        expect(same).toBe(conn)
      })
    })
    expect(pool.sql()).toEqual([
      'INSERT INTO "users" ("name") VALUES ($1)',
      "BEGIN",
      'SELECT "id" FROM "users"',
      "COMMIT",
    ])
    expect(new Set(pool.log.map((l) => l.client))).toEqual(new Set([1]))
    expect(pool.clients.map((c) => c.released)).toEqual([[undefined]])
  })

  it("releases the client when the callback throws", async () => {
    const pool = mockPgPool()
    await expect(
      usersDb("pg", pgDriver(pool)).connection(async () => {
        throw new Error("no")
      }),
    ).rejects.toThrow("no")
    expect(pool.clients[0]!.released).toEqual([undefined])
  })

  it("releases the client on abort, or destroys it with a statement in flight", async () => {
    for (const inFlight of [false, true]) {
      const pool = mockPgPool({ hold: /^SELECT/ })
      const ctrl = new AbortController()
      const run = usersDb("pg", pgDriver(pool)).connection(
        (conn) => (inFlight ? conn.selectFrom("users").select("id").many() : new Promise(() => {})),
        { signal: ctrl.signal },
      )
      await tick()
      ctrl.abort()
      await expect(run).rejects.toMatchObject({ name: "AbortError" })
      pool.settle()
      await tick()
      expect(pool.clients[0]!.released).toEqual([inFlight ? true : undefined])
    }
  })

  it("destroys the client when a transaction on it could not be ended", async () => {
    const pool = mockPgPool({ failOn: /^ROLLBACK/ })
    await usersDb("pg", pgDriver(pool)).connection(async (conn) => {
      await conn
        .transaction(async () => {
          throw new Error("no")
        })
        .catch(() => {})
    })
    expect(pool.clients[0]!.released).toEqual([true])
  })

  it("is the transaction's own instance inside a transaction", async () => {
    const pool = mockPgPool()
    await usersDb("pg", pgDriver(pool)).transaction(async (trx) => {
      await trx.connection(async (conn) => {
        expect(conn).toBe(trx)
      })
    })
    expect(pool.clients).toHaveLength(1)
  })

  it('holds the lock of a connection: "single" driver', async () => {
    const driver = recordingDriver("single")
    const db = usersDb("pg", driver)
    let outside: Promise<unknown> | undefined
    await db.connection(async (conn) => {
      outside = db.selectFrom("users").select("id").many()
      await tick()
      await conn.insertInto("users").values({ name: "a" }).exec()
    })
    await outside
    expect(driver.sql).toEqual([
      'INSERT INTO "users" ("name") VALUES ($1)',
      'SELECT "id" FROM "users"',
    ])
  })

  it("refuses a pooled driver without pin(), and an instance without a driver", async () => {
    const driver = recordingDriver()
    const error = await usersDb("pg", driver)
      .connection(async () => {})
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SumakError)
    expect((error as Error).message).toBe(
      'this driver cannot pin a connection; implement Driver.pin() or declare connection: "single"',
    )
    await expect(
      usersDb("pg", undefined as never).connection(async () => {}),
    ).rejects.toBeInstanceOf(MissingDriverError)
  })

  it("closes the pinned instance when the callback settles", async () => {
    const db = usersDb("pg", pgDriver(mockPgPool()))
    let c!: typeof db
    await db.connection(async (conn) => {
      c = conn
    })
    const error = await c
      .selectFrom("users")
      .select("id")
      .many()
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ConnectionClosedError)
    expect((error as Error).message).toBe(
      "this connection has been released; use the instance passed to db.connection() only inside its callback",
    )
  })
})
