import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { generateSchemaCode } from "../../src/introspect/generate.ts"
import { introspectPg } from "../../src/introspect/pg.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { applyMigration, planMigration } from "../../src/migrate/runner.ts"
import { integer } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite

beforeEach(async () => {
  pg = await sharedPglite()
})

type Tables = Record<string, any>
const connect = (tables: Tables) =>
  sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema: defineSchema({ tables }) })
const plan = async (tables: Tables, allowDestructive = false) => {
  const db = connect(tables)
  const live = await readLiveSchema(db, tables)
  const { steps } = planMigration(db, live.before, tables, { allowDestructive })
  return { steps: steps.map((s) => s.sql), warnings: live.warnings, removals: live.removals }
}
const push = async (tables: Tables, allowDestructive = false): Promise<void> => {
  const db = connect(tables)
  const live = await readLiveSchema(db, tables)
  await applyMigration(db, live.before, tables, { allowDestructive })
}
const clean = { steps: [], warnings: [], removals: [] }
const definitions = async (): Promise<string[]> =>
  (
    await pg.query<{ def: string }>(
      "SELECT conname || ': ' || pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'df_nodes'::regclass AND contype IN ('u', 'f') ORDER BY conname",
    )
  ).rows.map((r) => r.def)

const id = integer().primaryKey()
const parent = () => integer().references("df_nodes", "id")
const nodes = (column: unknown): Tables => ({ df_nodes: { id, parent: column } })
const LIVE = (clause: string) =>
  `CREATE TABLE df_nodes (id integer PRIMARY KEY, parent integer REFERENCES df_nodes (id) ${clause})`

describe("a deferrable foreign key on PostgreSQL", () => {
  it("is checked at commit, and the schema that made it plans nothing", async () => {
    const tables = nodes(parent().notNull().deferrable({ initiallyDeferred: true }))
    await push(tables)
    await pg.exec(
      "BEGIN; INSERT INTO df_nodes VALUES (1, 2); INSERT INTO df_nodes VALUES (2, 1); COMMIT",
    )
    await expect(pg.exec("BEGIN; INSERT INTO df_nodes VALUES (3, 9); COMMIT")).rejects.toThrow(
      /foreign key/,
    )
    await pg.exec("ROLLBACK")
    expect((await pg.query("SELECT id FROM df_nodes ORDER BY id")).rows).toEqual([
      { id: 1 },
      { id: 2 },
    ])
    expect(await plan(tables)).toEqual(clean)
  })

  it("stays as it is with a warning when the schema does not mention it", async () => {
    await pg.exec(LIVE("DEFERRABLE INITIALLY DEFERRED"))
    expect(await plan(nodes(parent()))).toEqual({
      steps: [],
      warnings: [
        'constraint "df_nodes_parent_fkey" on "df_nodes" is DEFERRABLE INITIALLY DEFERRED, which the schema does not say; it stays so. Declare deferrable to keep it in the schema, or deferrable: false to change it',
      ],
      removals: [],
    })
  })

  it("is named in a warning when another action replaces the key", async () => {
    await pg.exec(LIVE("ON DELETE CASCADE DEFERRABLE"))
    const lost =
      'constraint "df_nodes_parent_fkey" on "df_nodes" is DEFERRABLE, and the one that replaces it is not, because the schema does not say so'
    expect((await plan(nodes(parent()), true)).warnings).toContain(lost)
    expect((await plan(nodes(parent().deferrable()), true)).warnings).not.toContain(lost)
  })

  it("is altered in place in both directions", async () => {
    await pg.exec(LIVE(""))
    const deferred = nodes(parent().deferrable({ initiallyDeferred: true }))
    expect((await plan(deferred)).steps).toEqual([
      'ALTER TABLE "df_nodes" ALTER CONSTRAINT "df_nodes_parent_fkey" DEFERRABLE INITIALLY DEFERRED',
    ])
    await push(deferred)
    expect(await plan(deferred)).toEqual(clean)
    const never = nodes(parent().deferrable(false))
    expect((await plan(never)).steps).toEqual([
      'ALTER TABLE "df_nodes" ALTER CONSTRAINT "df_nodes_parent_fkey" NOT DEFERRABLE',
    ])
    await push(never)
    expect(await plan(never)).toEqual(clean)
    expect(await definitions()).toEqual([
      "df_nodes_parent_fkey: FOREIGN KEY (parent) REFERENCES df_nodes(id)",
    ])
  })

  it("is altered under the name it has in the database", async () => {
    await pg.exec(
      "CREATE TABLE df_nodes (id integer PRIMARY KEY, parent integer CONSTRAINT up REFERENCES df_nodes (id))",
    )
    const tables = nodes(parent().deferrable())
    expect((await plan(tables)).steps).toEqual([
      'ALTER TABLE "df_nodes" ALTER CONSTRAINT "up" DEFERRABLE',
    ])
    await push(tables)
    expect(await plan(tables)).toEqual(clean)
  })
})

describe("a deferrable unique constraint on PostgreSQL", () => {
  const seats = (deferrable?: boolean | { initiallyDeferred: boolean }): Tables => ({
    df_seats: { id, seat: integer().unique({ deferrable }) },
  })

  it("lets two rows swap their values", async () => {
    await push(seats({ initiallyDeferred: true }))
    await pg.exec(`
      INSERT INTO df_seats VALUES (1, 10), (2, 20);
      BEGIN;
      UPDATE df_seats SET seat = 20 WHERE id = 1;
      UPDATE df_seats SET seat = 10 WHERE id = 2;
      COMMIT;
    `)
    expect((await pg.query("SELECT seat FROM df_seats ORDER BY id")).rows).toEqual([
      { seat: 20 },
      { seat: 10 },
    ])
    expect(await plan(seats({ initiallyDeferred: true }))).toEqual(clean)
  })

  it("is kept with a warning, or replaced when the schema says otherwise", async () => {
    await pg.exec("CREATE TABLE df_seats (id integer PRIMARY KEY, seat integer UNIQUE DEFERRABLE)")
    const silent = await plan(seats())
    expect(silent.steps).toEqual([])
    expect(silent.warnings).toHaveLength(1)
    expect((await plan(seats(false), true)).steps).toEqual([
      'ALTER TABLE "df_seats" DROP CONSTRAINT "df_seats_seat_key"',
      'ALTER TABLE "df_seats" ADD CONSTRAINT "df_seats_seat_key" UNIQUE ("seat") NOT DEFERRABLE',
    ])
  })
})

describe("introspection of deferrable keys on PostgreSQL", () => {
  it("writes them into the generated code and names a primary key it cannot", async () => {
    const tables = {
      df_nodes: defineTable(
        "df_nodes",
        {
          id,
          parent: parent().deferrable({ initiallyDeferred: true }),
          seat: integer().unique({ deferrable: true }),
          a: integer(),
        },
        {
          constraints: {
            uniques: [
              { name: "df_uq", columns: ["a", "seat"], deferrable: { initiallyDeferred: true } },
            ],
            foreignKeys: [
              {
                name: "df_fk",
                columns: ["a"],
                references: { table: "df_nodes", columns: ["id"] },
                deferrable: true,
              },
            ],
          },
        },
      ),
    }
    await push(tables)
    await pg.exec("CREATE TABLE df_pk (id integer PRIMARY KEY DEFERRABLE)")
    const found = await introspectPg(pgliteDriver(pg))
    expect(found.warnings).toEqual([
      'primary key "df_pk_pkey" on "df_pk" is DEFERRABLE, which a schema cannot declare',
    ])
    const code = generateSchemaCode(found)
    expect(code).toContain('.references("df_nodes", "id").deferrable({ initiallyDeferred: true })')
    expect(code).toContain(".unique({ deferrable: true })")
    expect(code).toContain(
      '{ name: "df_uq", columns: ["a", "seat"], deferrable: { initiallyDeferred: true } },',
    )
    expect(code).toMatch(/name: "df_fk",[\s\S]*deferrable: true,/)
  })
})
