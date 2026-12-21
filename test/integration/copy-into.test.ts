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
    copy_rows: { id: integer().primaryKey(), note: text().notNull(), n: integer().notNull() },
  },
})
const DDL = "CREATE TABLE copy_rows (id int PRIMARY KEY, note text NOT NULL, n int NOT NULL)"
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

type Note = (typeof rows)[number]

async function* upTo(end: number, then?: Error): AsyncGenerator<Note> {
  for (const row of rows.slice(0, end)) yield row
  if (then) throw then
}

describe.each(["pg", "sqlite"] as const)("db.copyInto() without COPY on %s", (name) => {
  let db: Awaited<ReturnType<(typeof engines)["pg"]>>
  beforeAll(async () => {
    db = await engines[name]()
  })
  beforeEach(async () => {
    await db.deleteFrom("copy_rows").allRows().exec()
  })
  afterAll(async () => {
    await db.deleteFrom("copy_rows").allRows().exec()
  })

  const stored = () => db.selectFrom("copy_rows").selectAll().orderBy("id").many()

  it("writes 10,000 rows of an async generator", async () => {
    expect(await db.copyInto("copy_rows", upTo(TOTAL))).toEqual({ rows: TOTAL, method: "insert" })
    expect(await stored()).toEqual(rows)
  })

  it("leaves nothing when the source fails at row 5,000", async () => {
    const broken = new Error("file is gone")
    await expect(db.copyInto("copy_rows", upTo(5000, broken))).rejects.toBe(broken)
    expect(await stored()).toEqual([])
  })

  it("leaves nothing when row 5,000 breaks a constraint", async () => {
    const source = function* () {
      yield* rows.slice(0, 4999)
      yield* rows
    }
    await expect(db.copyInto("copy_rows", source())).rejects.toMatchObject({ kind: "unique" })
    expect(await stored()).toEqual([])
  })

  it("leaves nothing when a signal fires at row 5,000", async () => {
    const controller = new AbortController()
    const source = function* () {
      yield* rows.slice(0, 5000)
      controller.abort()
      yield* rows.slice(5000)
    }
    const { signal } = controller
    await expect(db.copyInto("copy_rows", source(), { signal })).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(await stored()).toEqual([])
  })

  it("inside a transaction undoes itself alone", async () => {
    await db.transaction(async (trx) => {
      await trx.insertInto("copy_rows").values(rows[0]!).exec()
      await expect(trx.copyInto("copy_rows", upTo(5000))).rejects.toMatchObject({ kind: "unique" })
    })
    expect(await stored()).toEqual([rows[0]])
  })
})
