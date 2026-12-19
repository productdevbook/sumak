import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

const schema = defineSchema({
  tables: { tx_users: { id: serial().primaryKey(), name: text().notNull() } },
})
const open = (pg: PGlite) => sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema })

let db: ReturnType<typeof open>

beforeEach(async () => {
  const pg = await sharedPglite()
  await pg.exec("CREATE TABLE tx_users (id serial PRIMARY KEY, name text NOT NULL)")
  db = open(pg)
})

const add = (on: typeof db, name: string) => on.insertInto("tx_users").values({ name }).exec()
const names = async () => (await db.selectFrom("tx_users").select("name").many()).map((r) => r.name)

describe("db.transaction() on PostgreSQL", () => {
  it("runs at the isolation level it was given", async () => {
    const rows = await db.transaction(
      (trx) => trx.executeCompiled({ sql: "SHOW transaction_isolation", params: [] }),
      { isolation: "SERIALIZABLE" },
    )
    expect(rows).toEqual([{ transaction_isolation: "serializable" }])
  })

  it("keeps the outer insert when an inner block throws and is caught", async () => {
    await db.transaction(async (trx) => {
      await add(trx, "outer")
      await trx
        .transaction(async (sp) => {
          await add(sp, "inner")
          throw new Error("inner")
        })
        .catch(() => {})
    })
    expect(await names()).toEqual(["outer"])
  })

  it("recovers from a failed statement inside an inner block", async () => {
    await db.transaction(async (trx) => {
      await add(trx, "outer")
      await trx
        .transaction((sp) => sp.executeCompiled({ sql: "SELECT * FROM tx_missing", params: [] }))
        .catch(() => {})
      await add(trx, "after")
    })
    expect(await names()).toEqual(["outer", "after"])
  })

  it("loses both inserts when the outer block throws after the inner one succeeded", async () => {
    await expect(
      db.transaction(async (trx) => {
        await add(trx, "outer")
        await trx.transaction((sp) => add(sp, "inner"))
        throw new Error("outer")
      }),
    ).rejects.toThrow("outer")
    expect(await names()).toEqual([])
  })
})
