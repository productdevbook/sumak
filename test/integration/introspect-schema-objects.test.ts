import { PGlite } from "@electric-sql/pglite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { CreateViewBuilder } from "../../src/builder/ddl/create-view.ts"
import { arg, createFunction } from "../../src/builder/ddl/function.ts"
import { createPolicy } from "../../src/builder/ddl/policy.ts"
import { createTrigger } from "../../src/builder/ddl/trigger.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { generateSchemaCode, introspectPg } from "../../src/introspect/index.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import { sql } from "../../src/query/sql.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import * as schemaFactories from "../../src/schema/index.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

const SOURCE_SQL = `
  CREATE ROLE iso_tester;
  CREATE TYPE iso_status AS ENUM ('new', 'active', 'done');
  CREATE TABLE iso_orders (
    id serial PRIMARY KEY,
    owner text NOT NULL,
    status iso_status NOT NULL DEFAULT 'new',
    note text,
    touched integer NOT NULL DEFAULT 0
  );
  CREATE TABLE iso_log (id serial PRIMARY KEY, msg text NOT NULL);

  CREATE FUNCTION iso_z_current_owner() RETURNS text LANGUAGE sql STABLE
    AS $$ SELECT current_setting('app.user', true) $$;
  CREATE FUNCTION iso_a_is_mine(who text) RETURNS boolean LANGUAGE sql STABLE
    AS $$ SELECT who = iso_z_current_owner() $$;
  CREATE FUNCTION iso_add(a integer, b integer DEFAULT 10) RETURNS integer LANGUAGE sql
    IMMUTABLE STRICT PARALLEL SAFE SECURITY DEFINER AS $$ SELECT a + b $$;
  CREATE FUNCTION iso_touch() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF TG_OP = 'INSERT' THEN
      NEW.note := coalesce(NEW.note, 'created');
    ELSE
      NEW.touched := OLD.touched + 1;
    END IF;
    RETURN NEW;
  END
  $$;
  CREATE FUNCTION iso_log_it() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    INSERT INTO iso_log (msg) VALUES (TG_ARGV[0] || ':' || NEW.owner);
    RETURN NULL;
  END
  $$;

  CREATE VIEW iso_z_active AS SELECT id, owner, status FROM iso_orders WHERE status <> 'done';
  CREATE VIEW iso_a_owners AS SELECT DISTINCT owner FROM iso_z_active;

  CREATE TRIGGER iso_orders_touch BEFORE INSERT OR UPDATE ON iso_orders
    FOR EACH ROW EXECUTE FUNCTION iso_touch();
  CREATE TRIGGER iso_orders_done AFTER UPDATE OF status ON iso_orders
    FOR EACH ROW WHEN (NEW.status = 'done' AND OLD.status IS DISTINCT FROM NEW.status)
    EXECUTE FUNCTION iso_log_it('done');

  ALTER TABLE iso_orders ENABLE ROW LEVEL SECURITY;
  ALTER TABLE iso_orders FORCE ROW LEVEL SECURITY;
  CREATE POLICY iso_read ON iso_orders FOR SELECT TO iso_tester USING (iso_a_is_mine(owner));
  CREATE POLICY iso_write ON iso_orders AS RESTRICTIVE FOR INSERT TO iso_tester
    WITH CHECK (iso_a_is_mine(owner));
  CREATE POLICY iso_all ON iso_orders AS PERMISSIVE FOR INSERT TO iso_tester
    WITH CHECK (true);
`

function evaluate(code: string): any {
  const body = code.replace(/^export const \w+ = /m, "return ")
  const scope: Record<string, unknown> = {
    ...schemaFactories,
    sql,
    arg,
    createFunction,
    createTrigger,
    createPolicy,
    CreateViewBuilder,
  }
  return new Function(...Object.keys(scope), body)(...Object.values(scope))
}

const objectsOf = (s: Awaited<ReturnType<typeof introspectPg>>) => ({
  enums: s.enums,
  views: s.views,
  functions: s.functions,
  triggers: s.triggers,
  rls: s.rls,
  policies: s.policies,
})

let source: PGlite
let target: PGlite | undefined

beforeEach(async () => {
  source = await sharedPglite()
})

afterEach(async () => {
  await target?.close()
  target = undefined
})

describe("introspect schema objects — pglite", () => {
  it("reads enums, views, functions, triggers, rls and policies", async () => {
    await source.exec(SOURCE_SQL)
    const s = await introspectPg(pgliteDriver(source))

    expect(s.enums).toEqual([{ name: "iso_status", values: ["new", "active", "done"] }])
    expect(s.views!.map((v) => v.name)).toEqual(["iso_z_active", "iso_a_owners"])
    expect(s.views![0]!.definition).toContain("FROM iso_orders")
    expect(s.views![0]!.definition.endsWith(";")).toBe(false)

    const names = s.functions!.map((f) => f.name)
    expect(names.indexOf("iso_z_current_owner")).toBeLessThan(names.indexOf("iso_a_is_mine"))
    const add = s.functions!.find((f) => f.name === "iso_add")!
    expect(add).toEqual({
      name: "iso_add",
      args: [
        { name: "a", type: "integer" },
        { name: "b", type: "integer", default: "10" },
      ],
      returns: "integer",
      language: "sql",
      body: " SELECT a + b ",
      volatility: "immutable",
      strict: true,
      security: "definer",
      parallel: "safe",
    })

    const done = s.triggers!.find((t) => t.name === "iso_orders_done")!
    expect(done).toMatchObject({
      table: "iso_orders",
      timing: "AFTER",
      events: ["UPDATE"],
      updateOf: ["status"],
      forEach: "ROW",
      functionName: "iso_log_it",
      functionArgs: ["done"],
    })
    expect(done.when).toContain("IS DISTINCT FROM")
    expect(s.triggers!.find((t) => t.name === "iso_orders_touch")).toMatchObject({
      timing: "BEFORE",
      events: ["INSERT", "UPDATE"],
    })

    expect(s.rls).toEqual({ iso_orders: "force" })
    expect(s.policies!.find((p) => p.name === "iso_read")).toMatchObject({
      command: "SELECT",
      permissive: true,
      roles: ["iso_tester"],
    })
    expect(s.policies!.find((p) => p.name === "iso_write")).toMatchObject({
      command: "INSERT",
      permissive: false,
      roles: ["iso_tester"],
    })
    expect(s.policies!.find((p) => p.name === "iso_write")!.withCheck).toContain("iso_a_is_mine")

    const col = s.tables
      .find((t) => t.name === "iso_orders")!
      .columns.find((c) => c.name === "status")!
    expect(col).toMatchObject({ dataType: "iso_status", enumName: "iso_status" })
  })

  it("skips objects that belong to an extension", async () => {
    await source.exec(`
      CREATE TYPE iso_ext_kind AS ENUM ('a');
      CREATE FUNCTION iso_ext_fn() RETURNS integer LANGUAGE sql AS 'SELECT 1';
      CREATE VIEW iso_ext_view AS SELECT 1 AS one;
      ALTER EXTENSION plpgsql ADD TYPE iso_ext_kind;
      ALTER EXTENSION plpgsql ADD FUNCTION iso_ext_fn();
      ALTER EXTENSION plpgsql ADD VIEW iso_ext_view;
    `)
    try {
      const s = await introspectPg(pgliteDriver(source))
      expect(s.enums).toEqual([])
      expect(s.functions).toEqual([])
      expect(s.views).toEqual([])
    } finally {
      await source.exec(`
        ALTER EXTENSION plpgsql DROP TYPE iso_ext_kind;
        ALTER EXTENSION plpgsql DROP FUNCTION iso_ext_fn();
        ALTER EXTENSION plpgsql DROP VIEW iso_ext_view;
      `)
    }
  })

  it("generated code rebuilds an equal database that behaves the same", async () => {
    await source.exec(SOURCE_SQL)
    const before = await introspectPg(pgliteDriver(source))
    const code = generateSchemaCode(before, { includeImport: false })
    expect(code).toContain("export const schema = defineSchema({")
    expect(code).toContain('const iso_statusEnum = namedEnum("iso_status"')
    expect(code).toContain('status: iso_statusEnum.column().notNull().defaultTo("new"),')

    target = new PGlite()
    await target.exec("CREATE ROLE iso_tester")
    const targetDriver = pgliteDriver(target)
    const db = sumak({
      dialect: pgDialect(),
      driver: targetDriver,
      schema: defineSchema({ tables: {} }),
    })
    await applyMigration(db, {}, evaluate(code))

    const fromGenerated = await introspectPg(targetDriver)
    const fromOriginal = await introspectPg(pgliteDriver(source))
    expect(objectsOf(fromGenerated)).toEqual(objectsOf(fromOriginal))
    expect(
      diffSchemas(
        evaluate(generateSchemaCode(fromGenerated, { includeImport: false })),
        evaluate(generateSchemaCode(fromOriginal, { includeImport: false })),
      ),
    ).toEqual([])

    await target.exec(`
      GRANT SELECT, INSERT ON iso_orders TO iso_tester;
      GRANT USAGE ON SEQUENCE iso_orders_id_seq TO iso_tester;
    `)
    await target.exec("INSERT INTO iso_orders (owner) VALUES ('alice'), ('bob')")
    const rows = async (q: string) => (await target!.query<Record<string, unknown>>(q)).rows

    expect(await rows("SELECT owner, note, touched FROM iso_orders ORDER BY id")).toEqual([
      { owner: "alice", note: "created", touched: 0 },
      { owner: "bob", note: "created", touched: 0 },
    ])
    await target.exec("UPDATE iso_orders SET note = 'edited' WHERE owner = 'alice'")
    await target.exec("UPDATE iso_orders SET status = 'done' WHERE owner = 'alice'")
    await target.exec("UPDATE iso_orders SET status = 'done' WHERE owner = 'alice'")
    expect(await rows("SELECT touched FROM iso_orders WHERE owner = 'alice'")).toEqual([
      { touched: 3 },
    ])
    expect(await rows("SELECT msg FROM iso_log")).toEqual([{ msg: "done:alice" }])
    expect(await rows("SELECT * FROM iso_a_owners")).toEqual([{ owner: "bob" }])
    expect(await rows("SELECT iso_add(1) AS v")).toEqual([{ v: 11 }])

    await target.query("SELECT set_config('app.user', 'alice', false)")
    await target.exec("SET ROLE iso_tester")
    try {
      expect(await rows("SELECT owner FROM iso_orders ORDER BY id")).toEqual([{ owner: "alice" }])
      await expect(target.exec("INSERT INTO iso_orders (owner) VALUES ('bob')")).rejects.toThrow(
        /row-level security/,
      )
      await target.exec("INSERT INTO iso_orders (owner) VALUES ('alice')")
    } finally {
      await target.exec("RESET ROLE")
    }
    expect(await rows("SELECT count(*)::int AS n FROM iso_orders")).toEqual([{ n: 3 }])
  })
})
