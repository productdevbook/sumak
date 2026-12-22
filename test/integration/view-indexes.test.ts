import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { compileDDL, ddl } from "../../src/ddl.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { generateSchemaCode } from "../../src/introspect/generate.ts"
import { introspectPg } from "../../src/introspect/pg.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { planMigration, runPlan } from "../../src/migrate/runner.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { AnySchema } from "../../src/schema/define-schema.ts"
import type { IndexDef } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite

const base = defineSchema({ tables: { vi_items: { id: integer().primaryKey(), name: text() } } })
const schema = (indexes?: readonly IndexDef[], withData = true) =>
  base.views(({ db, materialized }) => ({
    vi_mv: materialized(db.selectFrom("vi_items").select("id", "name"), {
      withData,
      ...(indexes === undefined ? {} : { indexes: indexes as never }),
    }),
  }))

const plan = async (desired: AnySchema, recreateViews = false) => {
  const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema: desired })
  const live = await readLiveSchema(db, desired, { recreateViews })
  const found = planMigration(db, live.before, desired, { allowDestructive: true })
  return { db, live, found, steps: found.steps.map((s) => s.sql) }
}
const push = async (desired: AnySchema): Promise<void> => {
  const { db, found } = await plan(desired)
  await runPlan(db, found)
}
const indexes = async (): Promise<string[]> =>
  (
    await pg.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE tablename = 'vi_mv' ORDER BY indexname",
    )
  ).rows.map((r) => r.indexdef)

const byId: IndexDef = { name: "vi_id", columns: ["id"], unique: true }
const byName: IndexDef = {
  name: "vi_name",
  columns: [{ column: "name", direction: "desc" }],
  where: "id > 5",
}

beforeEach(async () => {
  pg = await sharedPglite()
})

describe("the indexes of a live materialized view", () => {
  it("come with the view, allow a concurrent refresh and give no plan again", async () => {
    await push(schema([byId, byName]))
    expect(await indexes()).toEqual([
      "CREATE UNIQUE INDEX vi_id ON public.vi_mv USING btree (id)",
      "CREATE INDEX vi_name ON public.vi_mv USING btree (name DESC) WHERE (id > 5)",
    ])
    await pg.exec("INSERT INTO vi_items VALUES (1, 'a')")
    const { db, live, steps } = await plan(schema([byId, byName]))
    await pg.exec(
      compileDDL(db, ddl(db).refreshMaterializedView("vi_mv").concurrently().build()).sql,
    )
    expect((await pg.query("SELECT id FROM vi_mv")).rows).toEqual([{ id: 1 }])
    expect(steps).toEqual([])
    expect(live.removals).toEqual([])
  })

  it("are added, changed and dropped while the view stays", async () => {
    await pg.exec(`
      CREATE TABLE vi_items (id integer PRIMARY KEY, name text);
      CREATE MATERIALIZED VIEW vi_mv AS SELECT id, name FROM vi_items;
      CREATE INDEX vi_id ON vi_mv (id);
      CREATE INDEX vi_hand ON vi_mv (name);
    `)
    const { live, steps } = await plan(schema([byId, byName]))
    expect(live.removals).toEqual(["index vi_hand"])
    expect([...steps].sort()).toEqual([
      'CREATE INDEX "vi_name" ON "vi_mv" ("name" DESC) WHERE id > 5',
      'CREATE UNIQUE INDEX "vi_id" ON "vi_mv" ("id")',
      'DROP INDEX IF EXISTS "vi_hand"',
      'DROP INDEX IF EXISTS "vi_id"',
    ])
    await push(schema([byId, byName]))
    expect((await plan(schema([byId, byName]))).steps).toEqual([])
  })

  it("stay when the schema does not list any", async () => {
    await push(schema([byId]))
    const { live, steps } = await plan(schema())
    expect(steps).toEqual([])
    expect(live.removals).toEqual([])
    expect((await plan(schema([]))).steps).toEqual(['DROP INDEX IF EXISTS "vi_id"'])
  })

  it("are those of the schema after recreateViews", async () => {
    await push(schema([byId]))
    expect((await plan(schema([byName]), true)).steps).toEqual([
      'DROP MATERIALIZED VIEW IF EXISTS "vi_mv"',
      'CREATE MATERIALIZED VIEW "vi_mv" AS SELECT "id", "name" FROM "vi_items"',
      'CREATE INDEX "vi_name" ON "vi_mv" ("name" DESC) WHERE id > 5',
    ])
  })

  it("can be added to a view that was never filled", async () => {
    await push(schema(undefined, false))
    await push(schema([byId], false))
    expect(await indexes()).toHaveLength(1)
  })

  it("are written by introspection, with the view", async () => {
    await push(schema([byId]))
    await pg.exec("CREATE VIEW vi_a AS SELECT id FROM vi_mv")
    const found = await introspectPg(pgliteDriver(pg))
    expect(found.views!.map((v) => v.name)).toEqual(["vi_mv", "vi_a"])
    const code = generateSchemaCode(found)
    expect(code).toContain(".views(({ fromSql, materialized }) => ({")
    expect(code).toMatch(/vi_mv: materialized\(fromSql\(sql`[^`]+`\), \{\n +indexes: \[/)
    expect(code).toContain('name: "vi_id",')
    expect(code).toContain("unique: true,")
    expect(code).toMatch(/vi_a: fromSql\(/)
  })
})
