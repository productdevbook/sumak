import { describe, expect, it } from "vitest"

import type { QueryEvent } from "../../src/driver/types.ts"
import { pgDriver } from "../../src/drivers/pg.ts"
import { mockPgPool, recordingDriver, tick, usersDb } from "./recording-driver.ts"

const SELECT = 'SELECT "id" FROM "users"'
const aborted = { name: "AbortError" }

describe("aborting a transaction", () => {
  it("rejects at once, awaits the statement in flight, then sends ROLLBACK last and destroys the client", async () => {
    const pool = mockPgPool({ hold: /^SELECT/ })
    const events: QueryEvent[] = []
    const db = usersDb("pg", pgDriver(pool), (e) => events.push(e))
    const ctrl = new AbortController()
    let trx!: typeof db
    const settled: Promise<unknown>[] = []
    const run = db.transaction(
      async (t) => {
        trx = t
        const inFlight = t.selectFrom("users").select("id").many()
        const queued = t.insertInto("users").values({ name: "never sent" }).exec()
        settled.push(
          inFlight.catch((e) => e.name),
          queued.catch((e) => e.name),
        )
        await inFlight
      },
      { signal: ctrl.signal },
    )
    await tick()
    ctrl.abort()
    await expect(run).rejects.toMatchObject(aborted)
    await expect(trx.selectFrom("users").select("id").many()).rejects.toMatchObject(aborted)
    await expect(trx.transaction(async () => {})).rejects.toMatchObject(aborted)
    expect(await Promise.all(settled)).toEqual(["AbortError", "AbortError"])

    await tick()
    expect(pool.sql()).toEqual(["BEGIN", SELECT])
    expect(pool.clients[0]!.released).toEqual([])

    pool.settle()
    await tick()
    expect(pool.sql()).toEqual(["BEGIN", SELECT, "ROLLBACK"])
    expect(pool.clients[0]!.released).toEqual([true])
    expect(events.filter((e) => e.kind === "transaction")).toMatchObject([
      { phase: "start", txPhase: "begin" },
      { phase: "error", txPhase: "rollback", error: aborted },
    ])
  })

  it("rolls back and returns the client when nothing was in flight", async () => {
    const pool = mockPgPool()
    const ctrl = new AbortController()
    const run = usersDb("pg", pgDriver(pool)).transaction(() => new Promise(() => {}), {
      signal: ctrl.signal,
    })
    await tick()
    ctrl.abort()
    await expect(run).rejects.toMatchObject(aborted)
    await tick()
    expect(pool.sql()).toEqual(["BEGIN", "ROLLBACK"])
    expect(pool.clients[0]!.released).toEqual([undefined])
  })

  it("rolls the whole transaction back when it fires inside a savepoint", async () => {
    const driver = recordingDriver("single")
    const ctrl = new AbortController()
    const run = usersDb("pg", driver).transaction(
      (trx) => trx.transaction(() => new Promise(() => {})),
      { signal: ctrl.signal },
    )
    await tick()
    ctrl.abort()
    await expect(run).rejects.toMatchObject(aborted)
    await tick()
    expect(driver.sql).toEqual(["BEGIN", 'SAVEPOINT "sumak_sp_1"', "ROLLBACK"])
  })

  it("races the signal on the BEGIN/COMMIT path and gives the lock back", async () => {
    const driver = recordingDriver("single")
    const db = usersDb("pg", driver)
    const ctrl = new AbortController()
    const run = db.transaction(() => new Promise(() => {}), { signal: ctrl.signal })
    await tick()
    ctrl.abort()
    await expect(run).rejects.toMatchObject(aborted)
    await db.selectFrom("users").select("id").many()
    expect(driver.sql).toEqual(["BEGIN", "ROLLBACK", SELECT])
  })

  it("acquires and sends nothing when already aborted, or aborted while waiting for the lock", async () => {
    const pool = mockPgPool()
    await expect(
      usersDb("pg", pgDriver(pool)).transaction(async () => {}, { signal: AbortSignal.abort() }),
    ).rejects.toMatchObject(aborted)
    expect(pool.clients).toEqual([])

    const driver = recordingDriver("single")
    const db = usersDb("pg", driver)
    await db.transaction(async () => {
      const ctrl = new AbortController()
      const waiting = db.transaction(async () => {}, { signal: ctrl.signal })
      ctrl.abort()
      await expect(waiting).rejects.toMatchObject(aborted)
    })
    expect(driver.sql).toEqual(["BEGIN", "COMMIT"])
  })

  it("rolls back without calling the callback when it fires during BEGIN", async () => {
    const pool = mockPgPool({ hold: /^BEGIN/ })
    const ctrl = new AbortController()
    let called = false
    const run = usersDb("pg", pgDriver(pool)).transaction(
      async () => {
        called = true
      },
      { signal: ctrl.signal },
    )
    await tick()
    ctrl.abort()
    await expect(run).rejects.toMatchObject(aborted)
    pool.settle()
    await tick()
    expect(called).toBe(false)
    expect(pool.sql()).toEqual(["BEGIN", "ROLLBACK"])
  })

  it("ignores the signal once COMMIT has been sent", async () => {
    const pool = mockPgPool({ hold: /^COMMIT/ })
    const ctrl = new AbortController()
    const run = usersDb("pg", pgDriver(pool)).transaction(async () => "done", {
      signal: ctrl.signal,
    })
    await tick()
    expect(pool.sql()).toEqual(["BEGIN", "COMMIT"])
    ctrl.abort()
    pool.settle()
    await expect(run).resolves.toBe("done")
    expect(pool.clients[0]!.released).toEqual([undefined])
  })

  it("rolls back when a statement's own signal fires after it was sent, even if it is caught", async () => {
    const pool = mockPgPool({ hold: /^SELECT/ })
    const ctrl = new AbortController()
    const run = usersDb("pg", pgDriver(pool)).transaction(async (trx) => {
      await trx
        .selectFrom("users")
        .select("id")
        .many({ signal: ctrl.signal })
        .catch(() => {})
    })
    run.catch(() => {})
    await tick()
    ctrl.abort()
    await tick()
    pool.settle()
    await expect(run).rejects.toMatchObject(aborted)
    expect(pool.sql()).toEqual(["BEGIN", SELECT, "ROLLBACK"])
  })
})
