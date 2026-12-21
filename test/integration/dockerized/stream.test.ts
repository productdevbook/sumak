import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { AbortError } from "../../../src/driver/types.ts"
import { InvalidQueryError } from "../../../src/errors.ts"
import { integer, varchar } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"
import { enabled, enginesOf, openEngine } from "./engines.ts"
import type { LiveEngine } from "./engines.ts"

const TOTAL = 10_000
const schema = defineSchema({
  tables: {
    stream_rows: { id: integer().primaryKey(), note: varchar(200).notNull() },
    stream_seen: { id: integer().primaryKey() },
  },
})

describe.each(enginesOf("pg", "mysql", "mariadb", "mssql"))("streaming on %s", (name) => {
  let live: LiveEngine
  const open = () => sumak({ dialect: live.dialect, driver: live.driver, schema })
  let db: ReturnType<typeof open>

  beforeAll(async () => {
    if (!enabled) return
    live = await openEngine(name, "sumak_live_stream")
    await live.admin("DROP TABLE IF EXISTS stream_rows")
    await live.admin("DROP TABLE IF EXISTS stream_seen")
    await live.admin(
      "CREATE TABLE stream_rows (id int NOT NULL PRIMARY KEY, note varchar(200) NOT NULL)",
    )
    await live.admin("CREATE TABLE stream_seen (id int NOT NULL PRIMARY KEY)")
    db = open()
    for (let from = 0; from < TOTAL; from += 500) {
      const rows = Array.from({ length: 500 }, (_, i) => ({
        id: from + i + 1,
        note: "x".repeat(200),
      }))
      await db.insertInto("stream_rows").values(rows).exec()
    }
  })
  afterAll(async () => {
    await live?.close()
  })

  const rows = () => db.selectFrom("stream_rows").select("id", "note").orderBy("id")

  it.skipIf(!enabled)("yields every row once, in order, at any batch size", async () => {
    for (const batchSize of [1000, 2500, 20_000]) {
      let seen = 0
      for await (const row of rows().stream({ batchSize })) {
        expect(row.id).toBe(++seen)
      }
      expect(seen).toBe(TOTAL)
    }
  })

  it.skipIf(!enabled)("a break after 5 rows leaves a pool that answers", async () => {
    for (let round = 0; round < 5; round++) {
      let seen = 0
      for await (const _ of rows().stream()) if (++seen === 5) break
      expect(seen).toBe(5)
      const both = await Promise.all([rows().limit(1).many(), rows().limit(1).many()])
      expect(both.map((r) => r[0]!.id)).toEqual([1, 1])
    }
  })

  it.skipIf(!enabled)("two streams share the pool, each on a connection", async () => {
    const other = rows().stream({ batchSize: 50 })[Symbol.asyncIterator]()
    let seen = 0
    for await (const row of rows().stream({ batchSize: 50 })) {
      expect((await other.next()).value).toMatchObject({ id: row.id })
      if (++seen === 200) break
    }
    await other.return?.()
    expect(await rows().limit(1).many()).toHaveLength(1)
  })

  it.skipIf(!enabled)("in a transaction the connection is free after a break", async () => {
    await db.deleteFrom("stream_seen").allRows().exec()
    await db.transaction(async (trx) => {
      const inner = trx.selectFrom("stream_rows").select("id").orderBy("id")
      for await (const row of inner.stream()) {
        if (row.id < 5) continue
        const error = await inner
          .limit(1)
          .many()
          .catch((e: unknown) => e)
        expect(error).toBeInstanceOf(InvalidQueryError)
        break
      }
      await trx.insertInto("stream_seen").values({ id: 5 }).exec()
    })
    expect(await db.selectFrom("stream_seen").select("id").many()).toEqual([{ id: 5 }])
  })

  it.skipIf(!enabled)("a signal in the middle rejects, and the pool answers", async () => {
    const controller = new AbortController()
    let seen = 0
    const read = async () => {
      for await (const _ of rows().stream({ signal: controller.signal, batchSize: 10 })) {
        if (++seen === 25) controller.abort()
      }
    }
    await expect(read()).rejects.toBeInstanceOf(AbortError)
    expect(seen).toBe(25)
    const both = await Promise.all([rows().limit(1).many(), rows().limit(1).many()])
    expect(both).toHaveLength(2)
  })

  it.skipIf(!enabled)("a statement the server refuses rejects the first read", async () => {
    const missing = db.raw`SELECT * FROM stream_no_such_table`.stream()
    await expect(missing[Symbol.asyncIterator]().next()).rejects.toMatchObject({
      name: "DbError",
      kind: "unknown",
    })
    expect(await rows().limit(1).many()).toHaveLength(1)
  })
})
