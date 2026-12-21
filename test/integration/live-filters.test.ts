import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidConfigError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { introspect } from "../../src/introspect/index.ts"
import type { SchemaLike } from "../../src/migrate/diff.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import type { LiveSchemaOptions } from "../../src/migrate/live.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { sql as sqlText } from "../../src/query/sql.ts"
import { integer } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { role } from "../../src/schema/role.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite

beforeEach(async () => {
  pg = await sharedPglite()
})

const orders = { orders: { id: integer().primaryKey() } }

const plan = async (desired: SchemaLike, options: LiveSchemaOptions = {}) => {
  const db = sumak({
    dialect: pgDialect(),
    driver: pgliteDriver(pg),
    schema: defineSchema({ tables: orders }),
  })
  const live = await readLiveSchema(db, desired, options)
  const steps = planMigration(db, live.before, desired, { allowDestructive: true }).steps
  return { live, sql: steps.map((s) => s.sql) }
}

const OTHER_SERVICE = `
  CREATE TABLE orders (id integer PRIMARY KEY);
  CREATE TABLE other_svc_users (id integer PRIMARY KEY, name text);
  CREATE TABLE other_svc_shared (id integer PRIMARY KEY);
`

describe("readLiveSchema with exclude on PostgreSQL", () => {
  it("leaves a matching live table out of the removals and the plan, and the last match wins", async () => {
    await pg.exec(OTHER_SERVICE)
    const { live, sql } = await plan(defineSchema({ tables: orders }), {
      exclude: ["other_svc_*", "!other_svc_shared"],
    })
    expect(live.removals).toEqual(["table other_svc_shared"])
    expect(live.warnings).toEqual([])
    expect(sql).toEqual(['DROP TABLE IF EXISTS "other_svc_shared"'])
  })

  it("leaves the indexes, triggers, policies, grants and views of excluded names alone", async () => {
    await pg.exec(`
      ${OTHER_SERVICE}
      CREATE INDEX hand_idx ON other_svc_users (name);
      CREATE FUNCTION hand_fn() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
      CREATE TRIGGER hand_trigger BEFORE INSERT ON other_svc_users
        FOR EACH ROW EXECUTE FUNCTION hand_fn();
      ALTER TABLE other_svc_users ENABLE ROW LEVEL SECURITY;
      CREATE POLICY hand_policy ON other_svc_users USING (true);
      CREATE ROLE flt_app;
      GRANT SELECT ON other_svc_users TO flt_app;
      CREATE VIEW other_svc_view AS SELECT 1 AS x;
      CREATE MATERIALIZED VIEW other_svc_mv AS SELECT 1 AS x;
    `)
    const schema = defineSchema({
      tables: orders,
      views: {},
      triggers: [],
      rls: {},
      policies: [],
      roles: { flt_app: role() },
      grants: [],
    })
    const { live, sql } = await plan(schema, { exclude: ["other_svc_*"] })
    expect(live.removals).toEqual([])
    expect(sql).toEqual([])
    expect((await plan(schema)).live.removals).not.toEqual([])
  })

  it("keeps the enum and the trigger function an excluded table uses", async () => {
    await pg.exec(`
      ${OTHER_SERVICE}
      CREATE TYPE flt_state AS ENUM ('a');
      CREATE TYPE flt_unused AS ENUM ('b');
      ALTER TABLE other_svc_users ADD COLUMN states flt_state[];
      CREATE FUNCTION flt_fn() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
      CREATE TRIGGER flt_trigger BEFORE INSERT ON other_svc_users
        FOR EACH ROW EXECUTE FUNCTION flt_fn();
    `)
    const schema = defineSchema({ tables: orders, enums: {}, functions: [], triggers: [] })
    const { live, sql } = await plan(schema, { exclude: ["other_svc_*"] })
    expect(live.removals).toEqual(["enum flt_unused"])
    expect(sql).toEqual(['DROP TYPE IF EXISTS "flt_unused"'])
  })

  it("refuses a declared table or view that a pattern excludes, naming both", async () => {
    const run = plan(defineSchema({ tables: orders }), { exclude: ["ord*"] })
    await expect(run).rejects.toThrow(InvalidConfigError)
    await expect(run).rejects.toThrow(
      'the schema declares the table "orders", which the exclude pattern "ord*" leaves out',
    )
    const schema = defineSchema({ tables: orders }).views(({ fromSql }) => ({
      totals: fromSql(sqlText`SELECT 1 AS x`),
    }))
    await expect(plan(schema, { exclude: ["totals"] })).rejects.toThrow(
      'the schema declares the view "totals", which the exclude pattern "totals" leaves out',
    )
  })

  it("only warns about a foreign key to an excluded table", async () => {
    await pg.exec(`
      CREATE TABLE other_svc_users (id integer PRIMARY KEY);
      CREATE TABLE orders (
        id integer PRIMARY KEY,
        user_id integer CONSTRAINT orders_user REFERENCES other_svc_users (id) ON DELETE CASCADE
      );
    `)
    const warning =
      'foreign key "orders_user" on "orders" references the excluded table "other_svc_users"; it is not compared'
    const undeclared = await plan(
      { orders: { id: integer().primaryKey(), user_id: integer() } },
      { exclude: ["other_svc_*"] },
    )
    expect(undeclared.live.warnings).toEqual([warning])
    expect(undeclared.live.removals).toEqual([])
    expect(undeclared.sql).toEqual([])

    const declared = await plan(
      {
        orders: {
          id: integer().primaryKey(),
          user_id: integer().references("other_svc_users", "id"),
        },
      },
      { exclude: ["other_svc_*"] },
    )
    expect(declared.live.warnings).toEqual([warning])
    expect(declared.sql).toEqual([])
  })

  it("skips a table that an extension owns", async () => {
    await pg.exec(`
      CREATE TABLE orders (id integer PRIMARY KEY);
      CREATE TABLE ext_items (id integer PRIMARY KEY);
      ALTER EXTENSION plpgsql ADD TABLE ext_items;
    `)
    try {
      const { live, sql } = await plan(defineSchema({ tables: orders }))
      expect(live.removals).toEqual([])
      expect(sql).toEqual([])
      const read = await introspect(pgliteDriver(pg), "pg")
      expect(read.tables.map((t) => t.name)).toEqual(["orders"])
    } finally {
      await pg.exec("ALTER EXTENSION plpgsql DROP TABLE ext_items")
    }
  })
})

describe("readLiveSchema with schemas on PostgreSQL", () => {
  const schema = defineSchema({
    schemas: ["svc_a"],
    tables: { ...orders, "svc_a.items": { id: integer().primaryKey() } },
  })

  beforeEach(async () => {
    await pg.exec(`
      CREATE TABLE orders (id integer PRIMARY KEY);
      CREATE SCHEMA svc_a;
      CREATE TABLE svc_a.items (id integer PRIMARY KEY);
      CREATE SCHEMA svc_b;
      CREATE TABLE svc_b.users (id integer PRIMARY KEY);
      CREATE SCHEMA legacy;
      CREATE TABLE legacy.old (id integer PRIMARY KEY);
    `)
  })

  it("reads the namespaces the patterns select and lists what the schema lacks", async () => {
    const { live, sql } = await plan(schema, { schemas: ["svc_*"] })
    expect(live.removals).toEqual(["table svc_b.users", "schema svc_b"])
    expect(sql).toEqual(['DROP TABLE IF EXISTS "svc_b"."users"', 'DROP SCHEMA IF EXISTS "svc_b"'])
  })

  it("leaves a namespace alone when it holds an excluded table or no pattern selects it", async () => {
    const excluded = await plan(schema, { schemas: ["svc_*"], exclude: ["svc_b.*"] })
    expect(excluded.live.removals).toEqual([])
    expect(excluded.sql).toEqual([])
    const negated = await plan(schema, { schemas: ["svc_*", "!svc_b"] })
    expect(negated.live.removals).toEqual([])
    expect(negated.sql).toEqual([])
  })

  it("keeps an undeclared namespace when the schema does not manage namespaces", async () => {
    const { live, sql } = await plan(defineSchema({ tables: orders }), { schemas: ["svc_b"] })
    expect(live.removals).toEqual(["table svc_b.users"])
    expect(sql).toEqual(['DROP TABLE IF EXISTS "svc_b"."users"'])
  })

  it("refuses a declared namespace that no pattern selects", async () => {
    const run = plan(schema, { schemas: ["svc_b", "legacy"] })
    await expect(run).rejects.toThrow(InvalidConfigError)
    await expect(run).rejects.toThrow(
      'the schema declares the namespace "svc_a", which no pattern of schemas selects: "svc_b", "legacy"',
    )
  })

  it("is refused on a dialect without namespaces", async () => {
    const db = sumak({ dialect: sqliteDialect(), schema: defineSchema({ tables: orders }) })
    await expect(readLiveSchema(db, orders, { schemas: ["a"] })).rejects.toThrow(
      UnsupportedDialectFeatureError,
    )
  })

  it("selects the namespaces and tables introspect() reads", async () => {
    const read = async (options: Parameters<typeof introspect>[2]) => {
      const s = await introspect(pgliteDriver(pg), "pg", options)
      return s.tables.map((t) => (t.schema === undefined ? t.name : `${t.schema}.${t.name}`))
    }
    expect(await read({ schemas: ["svc_*"] })).toEqual(["orders", "svc_a.items", "svc_b.users"])
    expect(await read({ schemas: ["svc_*"], exclude: ["svc_b.*"] })).toEqual([
      "orders",
      "svc_a.items",
    ])
    expect(await read({ schemas: ["*"], include: ["*.*"], exclude: ["legacy.old"] })).toEqual([
      "svc_a.items",
      "svc_b.users",
    ])
  })
})
