import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { DbError } from "../../src/errors.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

const schema = defineSchema({
  tables: { batch_rows: { id: integer().primaryKey(), note: text() } },
})

describe("db.batch() on PostgreSQL", () => {
  let pg: Awaited<ReturnType<typeof sharedPglite>>
  const open = () => sumak({ dialect: pgDialect(), schema, driver: pgliteDriver(pg) })
  let db: ReturnType<typeof open>

  beforeAll(async () => {
    pg = await sharedPglite()
    db = open()
    await pg.exec("CREATE TABLE batch_rows (id int PRIMARY KEY, note text)")
  })
  beforeEach(async () => {
    await pg.exec("TRUNCATE batch_rows")
  })
  afterAll(async () => {
    await pg?.close()
  })

  const add = (id: number, note = "x") => db.insertInto("batch_rows").values({ id, note })
  const ids = async () => {
    const rows = await db.selectFrom("batch_rows").select("id").orderBy("id").many()
    return rows.map((row) => row.id)
  }

  it("resolves each result, a later statement seeing the ones before it", async () => {
    const [added, changed, read] = await db.batch([
      add(1).returning("id"),
      db.update("batch_rows").set({ note: "y" }).allRows(),
      db.selectFrom("batch_rows").select("id", "note"),
    ])
    expect(added).toEqual([{ id: 1 }])
    expect(changed).toEqual({ affected: 1 })
    expect(read).toEqual([{ id: 1, note: "y" }])
  })

  it("leaves nothing of the first statement when the second fails", async () => {
    const error = await db.batch([add(1), add(1), add(2)]).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DbError)
    expect(error).toMatchObject({ kind: "unique", batchIndex: 1 })
    expect(await ids()).toEqual([])
  })

  it("inside a transaction undoes the batch alone", async () => {
    await db.transaction(async (trx) => {
      await trx.insertInto("batch_rows").values({ id: 9 }).exec()
      const failed = trx.batch([
        trx.insertInto("batch_rows").values({ id: 1 }),
        trx.insertInto("batch_rows").values({ id: 9 }),
      ])
      await expect(failed).rejects.toMatchObject({ kind: "unique", batchIndex: 1 })
    })
    expect(await ids()).toEqual([9])
  })
})
