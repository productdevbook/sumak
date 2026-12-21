import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { createView } from "../../src/builder/ddl/create-view.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { planMigration, runPlan } from "../../src/migrate/runner.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite

const tables = { rv_items: { id: integer().primaryKey(), name: text() } }
const probe = sumak({ dialect: pgDialect(), schema: defineSchema({ tables }) })
const view = (name: string, materialized: boolean) => {
  const builder = createView(name)
  return (materialized ? builder.materialized() : builder)
    .asSelect(probe.selectFrom("rv_items").select("id", "name").build())
    .build()
}
const schema = defineSchema({
  tables,
  views: { rv_mv: view("rv_mv", true), rv_plain: view("rv_plain", false) },
})

const plan = async (recreateViews?: boolean) => {
  const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema })
  const live = await readLiveSchema(
    db,
    schema,
    recreateViews === undefined ? {} : { recreateViews },
  )
  return { db, live, found: planMigration(db, live.before, schema, { allowDestructive: true }) }
}

const indexes = async (): Promise<string[]> =>
  (
    await pg.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE tablename = 'rv_mv' ORDER BY indexname",
    )
  ).rows.map((r) => r.indexdef)

const INDEXES = [
  "CREATE INDEX rv_mv_lower ON public.rv_mv USING btree (lower(name) DESC) WHERE (id > 5)",
  "CREATE UNIQUE INDEX rv_mv_unique ON public.rv_mv USING btree (id)",
]

beforeEach(async () => {
  pg = await sharedPglite()
  await pg.exec(`
    CREATE TABLE rv_items (id integer PRIMARY KEY, name text);
    CREATE VIEW rv_plain AS SELECT id, name FROM rv_items;
    CREATE MATERIALIZED VIEW rv_mv AS SELECT id, name FROM rv_items WHERE id > 100;
    ${INDEXES.join(";")};
    INSERT INTO rv_items VALUES (1, 'a');
  `)
})

describe("a materialized view that exists", () => {
  it("gives one warning and no step", async () => {
    const { live, found } = await plan()
    expect(live.warnings).toEqual([
      'materialized view "rv_mv" not compared; pass --recreate-views to recreate it',
    ])
    expect(found.steps).toEqual([])
  })

  it("is dropped and created with its indexes with recreateViews, and nothing else is", async () => {
    const { db, live, found } = await plan(true)
    expect(live.warnings).toEqual([])
    expect(found.nodes.map((n) => n.type)).toEqual([
      "drop_view",
      "create_view",
      "create_index",
      "create_index",
    ])
    expect(found.steps[0]!.sql).toBe('DROP MATERIALIZED VIEW IF EXISTS "rv_mv"')
    expect(found.steps[1]!.sql).toMatch(/^CREATE MATERIALIZED VIEW "rv_mv" AS SELECT /)
    expect(found.steps.slice(2).map((s) => s.sql)).toEqual(INDEXES)

    await runPlan(db, found)
    expect(await indexes()).toEqual(INDEXES)
    expect((await pg.query("SELECT id FROM rv_mv")).rows).toEqual([{ id: 1 }])
  })
})
