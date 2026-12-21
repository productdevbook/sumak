import type { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { introspectPg } from "../../src/introspect/pg.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { applyMigration, planMigration } from "../../src/migrate/runner.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

// Real-PG proof that column-level CHECK constraints make it through the
// migration pipeline: the DDL compiles, the CHECK is enforced by the
// engine (INSERT of a bad row fails), and a valid row still goes in.

let pg: PGlite

beforeEach(async () => {
  pg = await sharedPglite()
})

afterAll(async () => {
  await pg?.close()
})

describe("column CHECK constraint — pglite roundtrip", () => {
  it("rejects rows that violate the check, accepts valid rows", async () => {
    const driver = pgliteDriver(pg)
    const schema = {
      ck_products: {
        id: serial().primaryKey(),
        name: text().notNull(),
        price: integer().notNull().check("price >= 0", { name: "ck_price_non_negative" }),
      },
    }
    const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: schema }) })

    await applyMigration(db, {}, schema)

    const good = await db
      .insertInto("ck_products")
      .values({ name: "shirt", price: 100 })
      .returningAll()
      .one()
    expect(good.price).toBe(100)

    await expect(
      db.insertInto("ck_products").values({ name: "broken", price: -1 }).exec(),
    ).rejects.toMatchObject({ kind: "check", constraint: "ck_price_non_negative" })
  })

  it("keeps the name in introspection and renames a check the database has under another", async () => {
    const driver = pgliteDriver(pg)
    const items = (name?: string) => ({
      ck_items: {
        id: serial().primaryKey(),
        price: integer().check("price >= 0", name === undefined ? {} : { name }),
      },
    })
    const schema = defineSchema({ tables: items("ck_items_positive") })
    const db = sumak({ dialect: pgDialect(), driver, schema })
    const names = async () =>
      (await introspectPg(driver)).tables
        .find((t) => t.name === "ck_items")!
        .constraints!.checks!.map((c) => c.name)

    await applyMigration(db, {}, items())
    expect(await names()).toEqual(["ck_items_price_check"])

    const live = await readLiveSchema(db, schema)
    expect(live.removals).toEqual(["constraint ck_items_price_check on ck_items"])
    const plan = planMigration(db, live.before, schema, { allowDestructive: true })
    expect(plan.steps.map((s) => s.sql)).toEqual([
      'ALTER TABLE "ck_items" DROP CONSTRAINT "ck_items_price_check"',
      'ALTER TABLE "ck_items" ADD CONSTRAINT "ck_items_positive" CHECK (price >= 0)',
    ])
    await applyMigration(db, live.before, schema, { allowDestructive: true })
    expect(await names()).toEqual(["ck_items_positive"])

    const again = await readLiveSchema(db, schema)
    expect(again.removals).toEqual([])
    expect(planMigration(db, again.before, schema).steps).toEqual([])
  })
})
