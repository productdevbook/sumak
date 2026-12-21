import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { createView } from "../../src/builder/ddl/create-view.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { Schema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite

beforeEach(async () => {
  pg = await sharedPglite()
})

const tables = { lsr_items: { id: serial().primaryKey(), name: text().notNull() } }
const probe = sumak({ dialect: pgDialect(), schema: defineSchema({ tables }) })
const read = (schema: Schema | typeof tables) => {
  const db = sumak({
    dialect: pgDialect(),
    driver: pgliteDriver(pg),
    schema: defineSchema({ tables }),
  })
  return readLiveSchema(db, schema)
}

const scratch = async (): Promise<number> =>
  (await pg.query("SELECT 1 FROM pg_namespace WHERE nspname LIKE 'sumak_scratch%'")).rows.length

describe("readLiveSchema — postgres", () => {
  it("returns an empty before for an empty database and writes nothing", async () => {
    const live = await read(defineSchema({ tables }))
    expect(live).toEqual({ before: {}, removals: [], warnings: [] })
    expect(await scratch()).toBe(0)
  })

  it("matches what the schema would create, so the diff is empty", async () => {
    await pg.exec("CREATE TABLE lsr_items (id serial PRIMARY KEY NOT NULL, name text NOT NULL)")
    const schema = defineSchema({ tables })
    const live = await read(schema)
    expect(live.removals).toEqual([])
    expect(diffSchemas(live.before, schema)).toEqual([])
    expect(await scratch()).toBe(0)
  })

  it("only lists the kinds the schema manages", async () => {
    await pg.exec(`
      CREATE TABLE lsr_items (id serial PRIMARY KEY NOT NULL, name text NOT NULL);
      CREATE VIEW lsr_hand_view AS SELECT 1 AS x;
      CREATE FUNCTION lsr_hand_fn() RETURNS int LANGUAGE sql AS 'SELECT 1';
      CREATE TYPE lsr_hand_enum AS ENUM ('a');
    `)
    expect((await read(tables)).removals).toEqual([])
    expect((await read(defineSchema({ tables }))).removals).toEqual([])
    expect((await read(defineSchema({ tables, views: {} }))).removals).toEqual([
      "view lsr_hand_view",
    ])
    expect((await read(defineSchema({ tables, functions: [] }))).removals).toEqual([
      "function lsr_hand_fn()",
    ])
    expect((await read(defineSchema({ tables, enums: [] }))).removals).toEqual([
      "enum lsr_hand_enum",
    ])
  })

  it("lists the tables, columns and indexes the schema does not have", async () => {
    await pg.exec(`
      CREATE TABLE lsr_items (id serial PRIMARY KEY NOT NULL, name text NOT NULL, legacy text);
      CREATE INDEX lsr_hand_idx ON lsr_items (name);
      CREATE TABLE lsr_hand_table (id int);
    `)
    const live = await read(defineSchema({ tables }))
    expect([...live.removals].sort()).toEqual([
      "column lsr_items.legacy",
      "index lsr_hand_idx",
      "table lsr_hand_table",
    ])
  })

  it("compares a changed column per attribute", async () => {
    await pg.exec("CREATE TABLE lsr_items (id serial PRIMARY KEY NOT NULL, name varchar(20))")
    const schema = defineSchema({ tables })
    const nodes = diffSchemas((await read(schema)).before, schema)
    expect(nodes).toHaveLength(1)
    const actions = (nodes[0] as { actions: { kind: string; set: { type: string } }[] }).actions
    expect(actions.map((a) => a.set.type)).toEqual(["set_data_type", "set_not_null"])
  })

  it("plans a column-level constraint that is missing from the live table", async () => {
    await pg.exec("CREATE TABLE lsr_items (id serial PRIMARY KEY NOT NULL, name text NOT NULL)")
    const withUnique = {
      lsr_items: { id: serial().primaryKey(), name: text().notNull().unique() },
    }
    const schema = defineSchema({ tables: withUnique })
    const live = await readLiveSchema(
      sumak({
        dialect: pgDialect(),
        driver: pgliteDriver(pg),
        schema: defineSchema({ tables: withUnique }),
      }),
      schema,
    )
    expect(live.warnings).toEqual([])
    const sqls = planMigration(probe, live.before, schema).steps.map((s) => s.sql)
    expect(sqls).toEqual([
      'ALTER TABLE "lsr_items" ADD CONSTRAINT "lsr_items_name_key" UNIQUE ("name")',
    ])
  })

  it("warns that materialized view definitions are not compared and lists a live one that is not declared", async () => {
    await pg.exec(`
      CREATE TABLE lsr_items (id serial PRIMARY KEY NOT NULL, name text NOT NULL);
      CREATE MATERIALIZED VIEW lsr_hand_mv AS SELECT 1 AS x;
      CREATE MATERIALIZED VIEW lsr_mv AS SELECT id FROM lsr_items;
    `)
    const mv = createView("lsr_mv")
      .materialized()
      .asSelect(probe.selectFrom("lsr_items").select("id").build())
      .build()
    const live = await read(defineSchema({ tables, views: { lsr_mv: mv } }))
    expect(live.warnings).toEqual([
      'materialized view "lsr_mv" not compared; pass --recreate-views to recreate it',
    ])
    expect(live.removals).toEqual(["materialized view lsr_hand_mv"])
  })

  it("takes every comparison inside a transaction it rolls back", async () => {
    await pg.exec("CREATE TABLE lsr_items (id serial PRIMARY KEY NOT NULL, name text NOT NULL)")
    const before = (await pg.query("SELECT nspname FROM pg_namespace ORDER BY nspname")).rows
    await read(defineSchema({ tables: { ...tables, lsr_more: { id: integer() } } }))
    expect((await pg.query("SELECT nspname FROM pg_namespace ORDER BY nspname")).rows).toEqual(
      before,
    )
    expect((await pg.query("SELECT 1 FROM pg_class WHERE relname = 'lsr_more'")).rows).toHaveLength(
      0,
    )
  })
})
