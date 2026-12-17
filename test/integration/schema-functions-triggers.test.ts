import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { createFunction } from "../../src/builder/ddl/function.ts"
import { triggerScope } from "../../src/builder/ddl/plpgsql.ts"
import { createTrigger } from "../../src/builder/ddl/trigger.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import { column, expr } from "../../src/query/expression.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite

beforeEach(async () => {
  pg = await sharedPglite()
})

const tables = {
  sft_items: { id: serial().primaryKey(), name: text().notNull(), price: integer().notNull() },
  sft_audit: { id: serial().primaryKey(), item: text().notNull() },
}
const probe = sumak({ dialect: pgDialect(), schema: defineSchema({ tables }) })
const scope = triggerScope<{ id: number; name: string; price: number }>(["id", "name", "price"])

const auditFn = (rejectFree: boolean) =>
  createFunction("sft_audit_item")
    .returns("trigger")
    .plpgsql((b) => {
      if (rejectFree) {
        b.if(expr(scope.new.price).lte(sql.lit(0)), (t) =>
          t.raise("exception", "price must be positive"),
        )
      }
      b.exec(probe.insertInto("sft_audit").values({ item: scope.new.name }))
      b.return(column("new"))
    })
    .buildNode()

const auditTrigger = createTrigger("sft_items_audit")
  .on("sft_items")
  .before("INSERT")
  .forEachRow()
  .executeFunction("sft_audit_item")
  .build()

const v1 = defineSchema({ tables, functions: [auditFn(false)], triggers: [auditTrigger] })
const v2 = defineSchema({ tables, functions: [auditFn(true)], triggers: [auditTrigger] })

const count = async (sql: string): Promise<number> =>
  (await pg.query<{ n: number }>(sql)).rows[0]!.n

describe("schema functions and triggers — pglite", () => {
  it("applies, observes the trigger, replaces the body, then removes both", async () => {
    const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema: v1 })
    await applyMigration(db, {}, v1)

    await pg.query("INSERT INTO sft_items (name, price) VALUES ('widget', 0)")
    expect(await count("SELECT count(*)::int AS n FROM sft_audit")).toBe(1)

    await applyMigration(db, v1, v2)
    await expect(
      pg.query("INSERT INTO sft_items (name, price) VALUES ('free', 0)"),
    ).rejects.toThrow(/price must be positive/)
    await pg.query("INSERT INTO sft_items (name, price) VALUES ('paid', 5)")
    expect(await count("SELECT count(*)::int AS n FROM sft_audit")).toBe(2)

    await applyMigration(db, v2, defineSchema({ tables }))
    expect(
      await count("SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'sft_audit_item'"),
    ).toBe(0)
    expect(
      await count("SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'sft_items_audit'"),
    ).toBe(0)
    await pg.query("INSERT INTO sft_items (name, price) VALUES ('free', 0)")
    expect(await count("SELECT count(*)::int AS n FROM sft_audit")).toBe(2)
  })
})
