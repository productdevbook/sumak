import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { AbortError } from "../../../src/driver/types.ts"
import {
  boolean,
  bytea,
  date,
  integer,
  jsonb,
  numeric,
  text,
  timestamptz,
  varchar,
} from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"
import { enabled, enginesOf, openEngine } from "./engines.ts"
import type { LiveEngine } from "./engines.ts"

const TOTAL = 10_000
const schema = defineSchema({
  tables: { copy_rows: { id: integer().primaryKey(), note: varchar(100) } },
})
const rows = Array.from({ length: TOTAL }, (_, i) => ({ id: i + 1, note: `row ${i}` }))

async function* upTo(end: number, then?: Error) {
  for (const row of rows.slice(0, end)) yield row
  if (then) throw then
}

describe.each(enginesOf("pg", "mysql", "mariadb", "mssql"))("many rows at once on %s", (name) => {
  let live: LiveEngine
  const open = () => sumak({ dialect: live.dialect, driver: live.driver, schema })
  let db: ReturnType<typeof open>
  const method = name === "pg" ? "copy" : "insert"

  beforeAll(async () => {
    if (!enabled) return
    live = await openEngine(name, "sumak_live_copy")
    await live.admin("DROP TABLE IF EXISTS copy_rows")
    await live.admin("CREATE TABLE copy_rows (id int NOT NULL PRIMARY KEY, note varchar(100) NULL)")
    db = open()
  })
  beforeEach(async () => {
    if (enabled) await live.admin("DELETE FROM copy_rows")
  })
  afterAll(async () => {
    await live?.close()
  })

  const stored = () => db.selectFrom("copy_rows").selectAll().orderBy("id").many()

  it.skipIf(!enabled)("copyInto() writes 10,000 rows of an async generator", async () => {
    expect(await db.copyInto("copy_rows", upTo(TOTAL))).toEqual({ rows: TOTAL, method })
    expect(await stored()).toEqual(rows)
  })

  it.skipIf(!enabled)("copyInto() leaves nothing when the source fails", async () => {
    const broken = new Error("file is gone")
    await expect(db.copyInto("copy_rows", upTo(5000, broken))).rejects.toBe(broken)
    expect(await stored()).toEqual([])
  })

  it.skipIf(!enabled)("copyInto() leaves nothing when a row breaks a constraint", async () => {
    const source = function* () {
      yield* rows.slice(0, 5000)
      yield* rows
    }
    await expect(db.copyInto("copy_rows", source())).rejects.toMatchObject({ kind: "unique" })
    expect(await stored()).toEqual([])
  })

  it.skipIf(!enabled)("copyInto() leaves nothing when a signal fires", async () => {
    const controller = new AbortController()
    const source = async function* () {
      yield* rows.slice(0, 5000)
      controller.abort()
      await new Promise(() => {})
    }
    await expect(
      db.copyInto("copy_rows", source(), { signal: controller.signal }),
    ).rejects.toBeInstanceOf(AbortError)
    expect(await stored()).toEqual([])
    const both = await Promise.all([stored(), stored()])
    expect(both).toEqual([[], []])
  })

  it.skipIf(!enabled)("copyInto() inside a transaction undoes itself alone", async () => {
    await db.transaction(async (trx) => {
      await trx.insertInto("copy_rows").values(rows[0]!).exec()
      await expect(trx.copyInto("copy_rows", upTo(200))).rejects.toMatchObject({ kind: "unique" })
      expect(await trx.copyInto("copy_rows", rows.slice(1, 300))).toEqual({ rows: 299, method })
    })
    expect(await stored()).toEqual(rows.slice(0, 300))
  })

  it.skipIf(!enabled)("insertMany() writes 10,000 rows, or none", async () => {
    expect(await db.insertMany("copy_rows", rows).exec()).toEqual({ affected: TOTAL })
    expect(await stored()).toHaveLength(TOTAL)
    await live.admin("DELETE FROM copy_rows WHERE id <> 10000")
    await expect(
      db.insertMany("copy_rows", rows, { chunkSize: 1000 }).exec(),
    ).rejects.toMatchObject({ kind: "unique", batchIndex: 9 })
    expect(await stored()).toEqual([rows.at(-1)])
  })

  it.skipIf(!enabled)("batch() applies every statement or none", async () => {
    const add = (id: number) => db.insertInto("copy_rows").values({ id, note: "a" })
    const results = await db.batch([
      add(1),
      db.update("copy_rows").set({ note: "b" }).allRows(),
      db.selectFrom("copy_rows").select("note"),
    ])
    expect(results.slice(1)).toEqual([{ affected: 1 }, [{ note: "b" }]])
    await expect(db.batch([add(2), add(1)])).rejects.toMatchObject({
      kind: "unique",
      batchIndex: 1,
    })
    expect(await stored()).toEqual([{ id: 1, note: "b" }])
  })
})

describe.each(enginesOf("pg"))("COPY on %s", (name) => {
  const kinds = defineSchema({
    tables: {
      copy_kinds: {
        id: integer().primaryKey(),
        body: text(),
        ok: boolean(),
        at: timestamptz(),
        day: date(),
        amount: numeric(20, 4),
        data: jsonb(),
        raw: bytea(),
        tags: text().array(),
      },
    },
  })
  let live: LiveEngine
  beforeAll(async () => {
    if (!enabled) return
    live = await openEngine(name, "sumak_live_copy")
    await live.admin("DROP TABLE IF EXISTS copy_kinds")
    await live.admin(
      "CREATE TABLE copy_kinds (id int PRIMARY KEY, body text, ok boolean, at timestamptz, day date, amount numeric(20, 4), data jsonb, raw bytea, tags text[])",
    )
  })
  afterAll(async () => {
    await live?.close()
  })

  it.skipIf(!enabled)("stores what an INSERT of the same rows stores", async () => {
    const db = sumak({ dialect: live.dialect, driver: live.driver, schema: kinds })
    const texts = ["", "\\N", "\\.", "a\tb\nc\rd\\e", '"quoted", {x}', "é 🙂", null]
    const given = texts.map((body, id) => ({
      id,
      body,
      ok: id % 2 === 0,
      at: new Date(id * 1000),
      day: "2024-02-29",
      amount: "12345678901234.5678",
      data: { body, list: [1, "two", null] },
      raw: new Uint8Array([0, 9, 10, 13, 92, 255, id]),
      tags: body === null ? null : [body, "NULL", "a,b"],
    }))
    const later = given.map((row) => ({ ...row, id: row.id + 100 }))
    expect(await db.copyInto("copy_kinds", given)).toEqual({ rows: texts.length, method: "copy" })
    await db.insertInto("copy_kinds").values(later).exec()
    const stored = await db.selectFrom("copy_kinds").selectAll().orderBy("id").many()
    const without = stored.map((row) => ({ ...row, id: 0 }))
    expect(without.slice(0, texts.length)).toEqual(without.slice(texts.length))
    expect(stored.slice(0, texts.length).map((row) => row.body)).toEqual(texts)
    expect(stored[3]!.tags).toEqual([texts[3], "NULL", "a,b"])
  })
})
