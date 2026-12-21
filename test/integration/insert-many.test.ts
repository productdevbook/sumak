import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { liveSqliteDialect } from "../helpers/live-server.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
) => BetterSqlite3Database

const TOTAL = 10_000
const schema = defineSchema({
  tables: {
    many_rows: { id: integer().primaryKey(), note: text().notNull(), n: integer().notNull() },
  },
})
const DDL = "CREATE TABLE many_rows (id int PRIMARY KEY, note text NOT NULL, n int NOT NULL)"
const rows = Array.from({ length: TOTAL }, (_, i) => ({ id: i + 1, note: `row ${i}`, n: i % 7 }))

const engines = {
  async pg() {
    const pg = await sharedPglite()
    await pg.exec(DDL)
    return sumak({ dialect: pgDialect(), schema, driver: pgliteDriver(pg), maxParameters: 5000 })
  },
  async sqlite() {
    const raw = new Database(":memory:")
    raw.exec(DDL)
    const db = sumak({ dialect: liveSqliteDialect(), schema, driver: betterSqlite3Driver(raw) })
    return db as unknown as Awaited<ReturnType<(typeof engines)["pg"]>>
  },
}

describe.each(["pg", "sqlite"] as const)("db.insertMany() on %s", (name) => {
  let db: Awaited<ReturnType<(typeof engines)["pg"]>>
  beforeAll(async () => {
    db = await engines[name]()
  })
  beforeEach(async () => {
    await db.deleteFrom("many_rows").allRows().exec()
  })
  afterAll(async () => {
    await db.deleteFrom("many_rows").allRows().exec()
  })

  const stored = () => db.selectFrom("many_rows").selectAll().orderBy("id").many()

  it("writes 10,000 rows of three columns", async () => {
    expect(await db.insertMany("many_rows", rows).exec()).toEqual({ affected: TOTAL })
    expect(await stored()).toEqual(rows)
  })

  it("returns the rows in the order they were given", async () => {
    const ids = await db.insertMany("many_rows", rows, { chunkSize: 999 }).returning("id").many()
    expect(ids).toEqual(rows.map(({ id }) => ({ id })))
  })

  it("writes none when the last one breaks a constraint", async () => {
    const twice = [...rows.slice(0, -1), rows[0]!]
    await expect(
      db.insertMany("many_rows", twice, { chunkSize: 1000 }).exec(),
    ).rejects.toMatchObject({ kind: "unique", batchIndex: 9 })
    expect(await stored()).toEqual([])
  })

  it("inside a transaction undoes itself alone", async () => {
    await db.transaction(async (trx) => {
      await trx.insertInto("many_rows").values({ id: 1, note: "kept", n: 0 }).exec()
      const failed = trx.insertMany("many_rows", rows.slice().reverse(), { chunkSize: 4000 }).exec()
      await expect(failed).rejects.toMatchObject({ kind: "unique" })
    })
    expect(await stored()).toEqual([{ id: 1, note: "kept", n: 0 }])
  })
})
