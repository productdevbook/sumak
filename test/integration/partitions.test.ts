import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { countDropped } from "../../src/cli/commands/plan-summary.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { InvalidConfigError, InvalidMigrationPlanError } from "../../src/errors.ts"
import { generateSchemaCode } from "../../src/introspect/generate.ts"
import { introspectPg } from "../../src/introspect/pg.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { planMigration, runPlan } from "../../src/migrate/runner.ts"
import type { MigrationOptions } from "../../src/migrate/runner.ts"
import { integer, text, timestamptz } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import type { PartitionDef, TableOptions } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite
beforeEach(async () => {
  pg = await sharedPglite()
})

const P2025: PartitionDef = { from: "2025-01-01T00:00:00Z", to: "2026-01-01T00:00:00Z" }
const P2026: PartitionDef = { from: "2026-01-01T00:00:00Z", to: "2027-01-01T00:00:00Z" }

const make = (partitions?: Record<string, PartitionDef>, more: TableOptions = {}) =>
  defineSchema({
    casing: "snake_case",
    tables: {
      events: defineTable(
        "events",
        { id: integer().notNull(), note: text(), createdAt: timestamptz().notNull() },
        {
          constraints: { primaryKey: ["id", "createdAt"] },
          partitionBy: { range: ["createdAt"] },
          ...(partitions === undefined ? {} : { partitions }),
          ...more,
        } as {},
      ),
    },
  })

const connect = (schema: ReturnType<typeof make>) =>
  sumak({ dialect: pgDialect(), schema, driver: pgliteDriver(pg) })

async function plan(schema: ReturnType<typeof make>, options: MigrationOptions = {}) {
  const db = connect(schema)
  const live = await readLiveSchema(db, schema)
  const made = planMigration(db, live.before, schema, options)
  return { db, live, made, steps: made.steps.map((s) => s.sql) }
}

async function push(schema: ReturnType<typeof make>, options: MigrationOptions = {}) {
  const { db, made } = await plan(schema, options)
  await runPlan(db, made, options)
  return db
}

const at = (table: string) => pg.query(`SELECT id FROM ${table} ORDER BY id`).then((r) => r.rows)

describe("partitions on PostgreSQL", () => {
  it("routes the rows, and a second plan has nothing to do", async () => {
    const schema = make({ events_2025: P2025, events_2026: P2026, events_rest: "default" })
    const db = await push(schema)
    await db
      .insertInto("events")
      .values([
        { id: 1, createdAt: new Date("2025-06-01T00:00:00Z") },
        { id: 2, createdAt: new Date("2026-06-01T00:00:00Z") },
        { id: 3, createdAt: new Date("2030-06-01T00:00:00Z") },
      ])
      .exec()
    expect(await at("events_2025")).toEqual([{ id: 1 }])
    expect(await at("events_rest")).toEqual([{ id: 3 }])
    expect(await db.selectFrom("events").select("id").orderBy("id").many()).toEqual([
      { id: 1 },
      { id: 2 },
      { id: 3 },
    ])
    const again = await plan(schema)
    expect(again.steps).toEqual([])
    expect(again.live.removals).toEqual([])
    expect(again.live.warnings).toEqual([])
  })

  it("adds, moves and drops partitions, and keeps the rows of one that moves", async () => {
    const db = await push(make({ events_2025: P2025, events_2026: P2026 }))
    await db
      .insertInto("events")
      .values({ id: 2, createdAt: new Date("2026-02-01T00:00:00Z") })
      .exec()
    const next = make({
      events_2026: { from: "2026-01-01T00:00:00Z", to: "2026-07-01T00:00:00Z" },
      events_late: { from: "2026-07-01T00:00:00Z" },
    })
    const { live, steps } = await plan(next, { allowDestructive: true })
    expect(live.removals).toEqual(["table events_2025"])
    expect(steps).toEqual([
      'DROP TABLE IF EXISTS "events_2025"',
      'ALTER TABLE "events" DETACH PARTITION "events_2026"',
      `ALTER TABLE "events" ATTACH PARTITION "events_2026" FOR VALUES FROM ('2026-01-01T00:00:00Z') TO ('2026-07-01T00:00:00Z')`,
      `CREATE TABLE "events_late" PARTITION OF "events" FOR VALUES FROM ('2026-07-01T00:00:00Z') TO (MAXVALUE)`,
    ])
    await push(next, { allowDestructive: true })
    expect(await at("events_2026")).toEqual([{ id: 2 }])
    expect((await plan(next)).steps).toEqual([])
  })

  it("leaves partitions alone the schema does not list", async () => {
    await push(make({ events_2025: P2025 }))
    const { live, steps } = await plan(make())
    expect(steps).toEqual([])
    expect(live.removals).toEqual([])
  })

  it("counts the rows of a partition it would drop", async () => {
    const db = await push(make({ events_2025: P2025, events_2026: P2026 }))
    await db
      .insertInto("events")
      .values({ id: 1, createdAt: new Date("2025-02-01T00:00:00Z") })
      .exec()
    const { made } = await plan(make({ events_2026: P2026 }), { allowDestructive: true })
    expect(await countDropped(db, made.nodes, undefined)).toEqual([
      expect.objectContaining({ object: "events_2025", rows: 1 }),
    ])
  })

  it("leaves an excluded partition alone, and refuses to declare one", async () => {
    await push(make({ events_2025: P2025, events_2026: P2026 }))
    const kept = make({ events_2026: P2026 })
    const live = await readLiveSchema(connect(kept), kept, { exclude: ["events_2025"] })
    expect(live.removals).toEqual([])
    expect(planMigration(connect(kept), live.before, kept).steps).toEqual([])
    await expect(readLiveSchema(connect(kept), kept, { exclude: ["events_2026"] })).rejects.toThrow(
      InvalidConfigError,
    )
  })

  it("refuses another key, and warns when the schema has none", async () => {
    await push(make({ events_2025: P2025 }))
    await expect(plan(make(undefined, { partitionBy: { range: ["id"] } }))).rejects.toThrow(
      InvalidMigrationPlanError,
    )
    const { live, steps } = await plan(
      make(undefined, { partitionBy: undefined, partitions: undefined } as TableOptions),
    )
    expect(steps).toEqual([])
    expect(live.warnings).toEqual([
      'table "events" is partitioned by RANGE (created_at), which the schema does not say; its partitions are not compared',
    ])
  })

  it("compares lists and hashes with their own partitions", async () => {
    const tables = {
      sales: defineTable(
        "sales",
        { region: text() },
        {
          partitionBy: { list: ["region"] },
          partitions: { sales_eu: { in: ["de", "it's", null] }, sales_rest: "default" },
        },
      ),
      jobs: defineTable(
        "jobs",
        { id: integer().notNull(), kind: text().notNull() },
        {
          partitionBy: { hash: ["id", "kind"] },
          partitions: {
            jobs_0: { modulus: 2, remainder: 0 },
            jobs_1: { modulus: 2, remainder: 1 },
          },
        },
      ),
    }
    const schema = defineSchema({ tables }) as unknown as ReturnType<typeof make>
    await push(schema)
    expect((await plan(schema)).steps).toEqual([])
    const read = await introspectPg(pgliteDriver(pg))
    expect(
      read.tables.map(({ name, partitionBy, partitions }) => ({ name, partitionBy, partitions })),
    ).toEqual([
      { name: "jobs", partitionBy: tables.jobs.partitionBy, partitions: tables.jobs.partitions },
      { name: "sales", partitionBy: tables.sales.partitionBy, partitions: tables.sales.partitions },
    ])
  })
})

describe("introspection of partitioned tables", () => {
  it("writes the key and the partitions, under the column keys of the schema", async () => {
    await pg.exec(`
      SET TimeZone TO 'UTC';
      CREATE TABLE logs (id integer NOT NULL, made_at date NOT NULL, PRIMARY KEY (id, made_at)) PARTITION BY RANGE (made_at, id);
      CREATE TABLE logs_a PARTITION OF logs FOR VALUES FROM (MINVALUE, MINVALUE) TO ('2026-01-01', 5);
      CREATE TABLE logs_b PARTITION OF logs FOR VALUES FROM ('2026-01-01', 5) TO ('2027-01-01', MINVALUE);
      CREATE TABLE "logs-rest" PARTITION OF logs DEFAULT;
    `)
    const read = await introspectPg(pgliteDriver(pg))
    expect(read.tables.map((t) => t.name)).toEqual(["logs"])
    expect(read.warnings).toBeUndefined()
    expect(generateSchemaCode(read)).toContain(`  }, {
      partitionBy: { range: ["madeAt", "id"] },
      partitions: {
        "logs-rest": "default",
        logs_a: { to: ["2026-01-01", 5] },
        logs_b: { from: ["2026-01-01", 5], to: ["2027-01-01", {"value":"MINVALUE"}] },
      },
      constraints: {`)
  })

  it("warns about what the schema cannot say", async () => {
    await pg.exec(`
      CREATE TABLE ex (made_at date NOT NULL) PARTITION BY RANGE ((extract(year FROM made_at)));
      CREATE TABLE deep (id integer) PARTITION BY RANGE (id);
      CREATE TABLE deep_a PARTITION OF deep FOR VALUES FROM (0) TO (10) PARTITION BY HASH (id);
      CREATE TABLE deep_a0 PARTITION OF deep_a FOR VALUES WITH (MODULUS 1, REMAINDER 0);
    `)
    const read = await introspectPg(pgliteDriver(pg))
    expect(read.tables.find((t) => t.name === "ex")?.partitionBy).toBeUndefined()
    expect(read.tables.find((t) => t.name === "deep")?.partitions).toEqual({
      deep_a: { from: 0, to: 10 },
    })
    expect(read.warnings).toEqual([
      'partition "deep_a" of "deep" is partitioned itself; its partitions are left out',
      expect.stringMatching(/^table "ex" is partitioned by RANGE \(.*a key with an expression/),
    ])
  })
})
