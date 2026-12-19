import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import type { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { caslAuthz, multiTenant, softDelete } from "../../src/plugin/factories.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { integer, serial, text, timestamptz } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

// Two tenants' rows in two schemas that each hold a table named "invoices". A plugin that lists
// "billing.invoices" must filter that table and leave "archive.invoices" to its own key.

let pg: PGlite

const columns = () => ({
  id: serial().primaryKey(),
  tenant_id: integer().notNull().defaultTo(0),
  name: text().notNull(),
  deleted_at: timestamptz(),
})

const schema = defineSchema({
  schemas: ["billing", "archive"],
  tables: { "billing.invoices": columns(), "archive.invoices": columns() },
})

beforeAll(async () => {
  pg = await sharedPglite()
})

afterAll(async () => {
  await pg?.close()
})

beforeEach(async () => {
  await pg.exec(`
    DROP SCHEMA IF EXISTS billing CASCADE;
    DROP SCHEMA IF EXISTS archive CASCADE;
    CREATE SCHEMA billing;
    CREATE SCHEMA archive;
    CREATE TABLE billing.invoices (id serial PRIMARY KEY, tenant_id int NOT NULL, name text NOT NULL, deleted_at timestamptz);
    CREATE TABLE archive.invoices (id serial PRIMARY KEY, tenant_id int NOT NULL, name text NOT NULL, deleted_at timestamptz);
    INSERT INTO billing.invoices (tenant_id, name) VALUES (1, 'mine-1'), (2, 'theirs-2'), (1, 'mine-3'), (2, 'theirs-4');
    INSERT INTO archive.invoices (tenant_id, name) VALUES (1, 'old-mine-1'), (2, 'old-theirs-2'), (1, 'old-mine-3'), (2, 'old-theirs-4');
  `)
})

const dbFor = (...plugins: SumakPlugin[]) =>
  sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema, plugins })

const tenantOne = (...tables: string[]) => multiTenant({ tables, tenantId: () => 1 })

async function names(table: "billing" | "archive"): Promise<string[]> {
  const { rows } = await pg.query<{ name: string }>(
    `SELECT name FROM ${table}.invoices ORDER BY id`,
  )
  return rows.map((r) => r.name)
}

describe("multiTenant with a qualified key against PGlite", () => {
  const db = () => dbFor(tenantOne("billing.invoices"))

  it("returns only the tenant's rows of the listed table", async () => {
    const rows = await db().selectFrom("billing.invoices").select("name", "tenant_id").many()
    expect(rows).toEqual([
      { name: "mine-1", tenant_id: 1 },
      { name: "mine-3", tenant_id: 1 },
    ])
  })

  it("leaves the table of the same name in another schema to its own key", async () => {
    const rows = await db().selectFrom("archive.invoices").select("name").many()
    expect(rows).toHaveLength(4)
  })

  it("updates only the tenant's rows", async () => {
    await db().update("billing.invoices").set({ name: "changed" }).allRows().exec()
    expect(await names("billing")).toEqual(["changed", "theirs-2", "changed", "theirs-4"])
    expect(await names("archive")).toEqual([
      "old-mine-1",
      "old-theirs-2",
      "old-mine-3",
      "old-theirs-4",
    ])
  })

  it("deletes only the tenant's rows", async () => {
    await db().deleteFrom("billing.invoices").allRows().exec()
    expect(await names("billing")).toEqual(["theirs-2", "theirs-4"])
    expect(await names("archive")).toHaveLength(4)
  })

  it("inserts under the tenant", async () => {
    await db().insertInto("billing.invoices").values({ name: "new" }).exec()
    const { rows } = await pg.query<{ tenant_id: number }>(
      "SELECT tenant_id FROM billing.invoices WHERE name = 'new'",
    )
    expect(rows).toEqual([{ tenant_id: 1 }])
  })

  it("filters each side of a join of the two tables by its own alias", async () => {
    const both = dbFor(tenantOne("billing.invoices", "archive.invoices"))
    const rows = await both
      .selectFrom("billing.invoices", "b")
      .innerJoin("archive.invoices", "a", ({ b, a }) => b.id.eq(a.id))
      .select(({ b, a }) => ({ billing: b.name, archive: a.name }))
      .many()
    expect(rows).toEqual([
      { billing: "mine-1", archive: "old-mine-1" },
      { billing: "mine-3", archive: "old-mine-3" },
    ])

    const onlyArchive = await dbFor(tenantOne("archive.invoices"))
      .selectFrom("billing.invoices", "b")
      .innerJoin("archive.invoices", "a", ({ b }) => b.id.gt(0))
      .select(({ b, a }) => ({ billing: b.name, archive: a.name }))
      .many()
    expect(new Set(onlyArchive.map((r) => r.archive))).toEqual(
      new Set(["old-mine-1", "old-mine-3"]),
    )
    expect(onlyArchive.map((r) => r.billing)).toContain("theirs-2")
  })

  it("updates through UPDATE ... FROM without touching another tenant's row", async () => {
    const both = dbFor(tenantOne("billing.invoices", "archive.invoices"))
    await both
      .update("billing.invoices")
      .set({ name: "joined" })
      .from("archive.invoices", "a")
      .where(({ invoices, a }) => invoices.id.eq(a.id))
      .exec()
    expect(await names("billing")).toEqual(["joined", "theirs-2", "joined", "theirs-4"])
  })

  it("deletes through DELETE ... USING without touching another tenant's row", async () => {
    const both = dbFor(tenantOne("billing.invoices", "archive.invoices"))
    await both
      .deleteFrom("billing.invoices")
      .using("archive.invoices", "a")
      .where(({ invoices, a }) => invoices.id.eq(a.id))
      .exec()
    expect(await names("billing")).toEqual(["theirs-2", "theirs-4"])
  })

  it("upserts without overwriting another tenant's row", async () => {
    await db()
      .insertInto("billing.invoices")
      .values({ id: 2, name: "taken" })
      .onConflict(["id"])
      .doUpdate({ name: "taken" })
      .exec()
    expect(await names("billing")).toEqual(["mine-1", "theirs-2", "mine-3", "theirs-4"])
  })
})

describe("the other plugins with a qualified key against PGlite", () => {
  it("softDelete hides and soft-deletes only the tenant's rows", async () => {
    const db = dbFor(softDelete({ tables: ["billing.invoices"] }), tenantOne("billing.invoices"))
    await db.softDelete("billing.invoices").allRows().exec()
    const { rows } = await pg.query<{ name: string; gone: boolean }>(
      "SELECT name, deleted_at IS NOT NULL AS gone FROM billing.invoices ORDER BY id",
    )
    expect(rows.filter((r) => r.gone).map((r) => r.name)).toEqual(["mine-1", "mine-3"])
    expect(await db.selectFrom("billing.invoices").select("name").many()).toEqual([])
    await db.restore("billing.invoices").allRows().exec()
    expect(await db.selectFrom("billing.invoices").select("name").many()).toHaveLength(2)
  })

  it("softDelete reads only live rows of the listed table", async () => {
    await pg.exec("UPDATE billing.invoices SET deleted_at = now() WHERE name = 'mine-1'")
    const db = dbFor(softDelete({ tables: ["billing.invoices"] }))
    const live = await db.selectFrom("billing.invoices").select("name").many()
    expect(live.map((r) => r.name)).toEqual(["theirs-2", "mine-3", "theirs-4"])
    expect(await db.selectFrom("archive.invoices").select("name").many()).toHaveLength(4)
  })

  it("caslAuthz returns, updates and deletes only the rows the ability allows", async () => {
    const { can, build } = new AbilityBuilder(createMongoAbility)
    can(["read", "update", "delete"], "Invoice", { tenant_id: 1 })
    const db = dbFor(caslAuthz({ ability: build(), subjects: { "billing.invoices": "Invoice" } }))
    expect(
      (await db.selectFrom("billing.invoices").select("name").many()).map((r) => r.name),
    ).toEqual(["mine-1", "mine-3"])
    await db.update("billing.invoices").set({ name: "changed" }).allRows().exec()
    expect(await names("billing")).toEqual(["changed", "theirs-2", "changed", "theirs-4"])
    await db.deleteFrom("billing.invoices").allRows().exec()
    expect(await names("billing")).toEqual(["theirs-2", "theirs-4"])
    expect(await names("archive")).toHaveLength(4)
  })
})
