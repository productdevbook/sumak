import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { AbortError } from "../../../src/driver/types.ts"
import { QueryTimeoutError } from "../../../src/errors.ts"
import { integer } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"
import type { CompiledQuery } from "../../../src/types.ts"
import { enabled, enginesOf, openEngine } from "./engines.ts"
import type { EngineName, LiveEngine } from "./engines.ts"

const schema = defineSchema({ tables: { cancel_rows: { id: integer().primaryKey() } } })

const SLEEP: Record<EngineName, (marker: string) => string> = {
  pg: (marker) => `SELECT pg_sleep(10) /* ${marker} */`,
  mysql: (marker) => `SELECT SLEEP(10) /* ${marker} */ AS slept`,
  mariadb: (marker) => `SELECT SLEEP(10) /* ${marker} */ AS slept`,
  mssql: (marker) => `WAITFOR DELAY '00:00:10' /* ${marker} */`,
}
const mysqlList = (marker: string) =>
  `SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE INFO LIKE '%${marker}%' AND ID <> CONNECTION_ID()`
const RUNNING: Record<EngineName, (marker: string) => string> = {
  pg: (marker) =>
    `SELECT count(*)::int AS n FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%${marker}%' AND pid <> pg_backend_pid()`,
  mysql: mysqlList,
  mariadb: mysqlList,
  mssql: (marker) =>
    `SELECT COUNT(*) AS n FROM sys.dm_exec_requests r CROSS APPLY sys.dm_exec_sql_text(r.sql_handle) t WHERE t.text LIKE '%${marker}%' AND r.session_id <> @@SPID`,
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe.each(enginesOf("pg", "mysql", "mariadb", "mssql"))("cancelling on %s", (name) => {
  let live: LiveEngine
  const open = () => sumak({ dialect: live.dialect, driver: live.driver, schema })
  let db: ReturnType<typeof open>

  beforeAll(async () => {
    if (!enabled) return
    live = await openEngine(name, "sumak_live_cancel")
    await live.admin("DROP TABLE IF EXISTS cancel_rows")
    await live.admin("CREATE TABLE cancel_rows (id int NOT NULL PRIMARY KEY)")
    db = open()
  })
  afterAll(async () => {
    await live?.close()
  })

  const running = async (marker: string): Promise<number> =>
    Number((await live.admin(RUNNING[name](marker)))[0]!.n)
  const untilRunning = async (marker: string, count: number, within: number): Promise<void> => {
    const deadline = performance.now() + within
    while ((await running(marker)) !== count) {
      if (performance.now() > deadline) {
        throw new Error(`not ${count} statements running after ${within} ms`)
      }
      await wait(20)
    }
  }
  const sleep = (marker: string): CompiledQuery => ({ sql: SLEEP[name](marker), params: [] })

  /** Starts `run`, aborts it 100 ms after its statement shows up, and says how it ended. */
  const abortRunning = async (
    marker: string,
    count: number,
    run: (signal: AbortSignal) => Promise<unknown>,
  ) => {
    const controller = new AbortController()
    let settledAt = 0
    const call = run(controller.signal)
      .catch((error: unknown) => error)
      .finally(() => {
        settledAt = performance.now()
      })
    await untilRunning(marker, count, 5000)
    await wait(100)
    const abortedAt = performance.now()
    controller.abort()
    const error = await call
    return { error, took: settledAt - abortedAt }
  }

  it.skipIf(!enabled)("rejects at once, and the server stops the statement", async () => {
    const marker = `sumak_one_${name}`
    const { error, took } = await abortRunning(marker, 1, (signal) =>
      db.executeCompiled(sleep(marker), { signal }),
    )
    expect(error).toBeInstanceOf(AbortError)
    expect(took).toBeLessThan(400)
    await untilRunning(marker, 0, 2000)
  })

  it.skipIf(!enabled)("also with every pooled connection busy", async () => {
    const marker = `sumak_busy_${name}`
    const { error, took } = await abortRunning(marker, 2, async (signal) => {
      const both = await Promise.allSettled([
        db.executeCompiled(sleep(marker), { signal }),
        db.executeCompiled(sleep(marker), { signal }),
      ])
      return both.map((result) => (result.status === "rejected" ? result.reason : result.value))
    })
    expect(error).toEqual([expect.any(AbortError), expect.any(AbortError)])
    expect(took).toBeLessThan(400)
    await untilRunning(marker, 0, 2000)
    expect(await db.executeCompiled({ sql: "SELECT 1 AS one", params: [] })).toEqual([{ one: 1 }])
  })

  it.skipIf(!enabled)("a time limit stops it as well", async () => {
    const marker = `sumak_limit_${name}`
    const start = performance.now()
    const error = await db
      .executeCompiled(sleep(marker), { timeoutMs: 200 })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(QueryTimeoutError)
    expect(performance.now() - start).toBeLessThan(1000)
    await untilRunning(marker, 0, 2000)
  })

  it.skipIf(!enabled)("rolls back a transaction, and the pool goes on", async () => {
    const marker = `sumak_tx_${name}`
    const { error, took } = await abortRunning(marker, 1, (signal) =>
      db.transaction(
        async (trx) => {
          await trx.insertInto("cancel_rows").values({ id: 1 }).exec()
          await trx.executeCompiled(sleep(marker))
        },
        { signal },
      ),
    )
    expect(error).toBeInstanceOf(AbortError)
    expect(took).toBeLessThan(400)
    await untilRunning(marker, 0, 2000)
    for (let i = 0; i < 4; i++) {
      expect(await db.selectFrom("cancel_rows").select("id").many()).toEqual([])
    }
  })
})
