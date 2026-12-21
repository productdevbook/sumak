import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { DbError } from "../../../src/errors.ts"
import { integer } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"
import { enabled, enginesOf, openEngine } from "./engines.ts"
import type { LiveEngine } from "./engines.ts"

const schema = defineSchema({
  tables: { deadlock_rows: { id: integer().primaryKey(), n: integer().notNull() } },
})

function gate(): { open: () => void; opened: Promise<void> } {
  let open = (): void => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, opened }
}

describe.each(enginesOf("mysql", "mariadb"))("a transaction %s ended", (name) => {
  let live: LiveEngine
  const connect = () => sumak({ dialect: live.dialect, driver: live.driver, schema })
  let db: ReturnType<typeof connect>

  beforeAll(async () => {
    if (!enabled) return
    live = await openEngine(name, "sumak_live_deadlock")
    await live.admin("DROP TABLE IF EXISTS deadlock_rows")
    await live.admin("CREATE TABLE deadlock_rows (id int PRIMARY KEY, n int NOT NULL)")
    db = connect()
  })
  beforeEach(async () => {
    if (!enabled) return
    await live.admin("DELETE FROM deadlock_rows")
    await live.admin("INSERT INTO deadlock_rows VALUES (1, 0), (2, 0)")
  })
  afterAll(async () => {
    await live?.close()
  })

  const bump = (on: typeof db, id: number) =>
    on
      .update("deadlock_rows")
      .set({ n: 1 })
      .where(({ deadlock_rows }) => deadlock_rows.id.eq(id))
      .exec()
  const markers = async () =>
    (await live.admin("SELECT id FROM deadlock_rows WHERE id > 100")).map((row) => row.id)

  it.skipIf(!enabled)("a caught deadlock leaves no row that was written after it", async () => {
    const gates = [gate(), gate()] as const
    const run = (first: number, second: number, marker: number) =>
      db.transaction(async (trx) => {
        await bump(trx, first)
        gates[first - 1]!.open()
        await gates[second - 1]!.opened
        await bump(trx, second).catch(() => {})
        await trx
          .insertInto("deadlock_rows")
          .values({ id: marker, n: 0 })
          .exec()
          .catch(() => {})
        return marker
      })
    const results = await Promise.allSettled([run(1, 2, 101), run(2, 1, 102)])
    const lost = results.filter((result) => result.status === "rejected")
    expect(lost).toHaveLength(1)
    expect(lost[0]!.reason).toBeInstanceOf(DbError)
    expect(lost[0]!.reason).toMatchObject({ kind: "deadlock", nativeCode: 1213 })
    const kept = results.find((result) => result.status === "fulfilled")!
    expect(await markers()).toEqual([kept.value])
  })

  it.skipIf(!enabled)("neither does a caught lock wait timeout", async () => {
    const held = gate()
    const done = gate()
    const holder = db.transaction(async (trx) => {
      await bump(trx, 1)
      held.open()
      await done.opened
    })
    await held.opened
    const waiter = db.transaction(async (trx) => {
      await trx.executeCompiledNoRows({ sql: "SET innodb_lock_wait_timeout = 1", params: [] })
      await bump(trx, 1).catch(() => {})
      await trx
        .insertInto("deadlock_rows")
        .values({ id: 103, n: 0 })
        .exec()
        .catch(() => {})
    })
    const error = await waiter.catch((e: unknown) => e)
    done.open()
    await holder
    expect(error).toBeInstanceOf(DbError)
    expect(error).toMatchObject({ kind: "timeout", nativeCode: 1205 })
    expect(await markers()).toEqual([])
  })
})
