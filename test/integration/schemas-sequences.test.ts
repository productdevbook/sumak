import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { generateSchemaCode, introspectPg } from "../../src/introspect/index.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { applyMigration, planMigration } from "../../src/migrate/runner.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sequence } from "../../src/schema/sequence.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite

beforeEach(async () => {
  pg = await sharedPglite()
})

const make = (
  options: {
    sequences?: Record<string, ReturnType<typeof sequence>>
    declareSequences?: boolean
  } = {},
) =>
  defineSchema({
    casing: "snake_case",
    schemas: ["billing"],
    ...(options.declareSequences === false
      ? {}
      : {
          sequences: options.sequences ?? {
            invoiceNo: sequence({ start: 1000 }),
            "billing.receipt_no": sequence({
              as: "integer",
              increment: 2,
              cycle: true,
              ownedBy: "billing.invoices.receiptNo",
            }),
          },
        }),
    tables: {
      users: { id: serial().primaryKey(), fullName: text() },
      "billing.invoices": {
        id: serial().primaryKey(),
        invoiceNo:
          options.declareSequences === false
            ? integer().notNull()
            : integer()
                .notNull()
                .defaultTo(sql`nextval('"invoiceNo"')`),
        receiptNo: integer(),
        customerId: integer().references("users", "id"),
        previousId: integer().references("billing.invoices", "id"),
      },
    },
  })

const connect = (schema = make()) =>
  sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema })

const scratch = async (): Promise<number> =>
  (await pg.query("SELECT 1 FROM pg_namespace WHERE nspname LIKE 'sumak_scratch%'")).rows.length

const sequencesOf = async (): Promise<string[]> =>
  (
    (await pg.query(
      "SELECT schemaname || '.' || sequencename AS name FROM pg_sequences ORDER BY 1",
    )) as { rows: { name: string }[] }
  ).rows.map((r) => r.name)

describe("schemas and sequences on PostgreSQL", () => {
  it("creates the namespace, the sequences and the tables", async () => {
    const schema = make()
    const db = connect(schema)
    const result = await applyMigration(db, {}, schema)
    expect(result.statements[0]).toBe('CREATE SCHEMA "billing"')
    expect(await sequencesOf()).toEqual([
      "billing.invoices_id_seq",
      "billing.receipt_no",
      "public.invoiceNo",
      "public.users_id_seq",
    ])
    await pg.exec("INSERT INTO billing.invoices (id) VALUES (1)")
    expect((await pg.query("SELECT invoice_no FROM billing.invoices")).rows).toEqual([
      { invoice_no: 1000 },
    ])
  })

  it("reads the database back as the schema: no step, no removal, nothing left behind", async () => {
    const schema = make()
    const db = connect(schema)
    await applyMigration(db, {}, schema)
    const live = await readLiveSchema(db, schema)
    expect(live.removals).toEqual([])
    expect(live.warnings).toEqual([])
    expect(diffSchemas(live.before, schema)).toEqual([])
    expect(await scratch()).toBe(0)
    expect(await sequencesOf()).toContain("billing.receipt_no")
  })

  it("an empty database reads as an empty before", async () => {
    const live = await readLiveSchema(connect(), make())
    expect(live).toEqual({ before: {}, removals: [], warnings: [] })
  })

  it("a listed namespace that exists but is empty is not created again", async () => {
    await pg.exec("CREATE SCHEMA billing")
    const schema = make({ declareSequences: false })
    const live = await readLiveSchema(connect(), schema)
    const steps = planMigration(connect(), live.before, schema).steps.map((s) => s.sql)
    expect(steps).not.toContain('CREATE SCHEMA "billing"')
    expect(steps.some((s) => s.startsWith('CREATE TABLE "billing"."invoices"'))).toBe(true)
  })

  it("tables in the default namespace only: the listed namespace is created", async () => {
    await pg.exec("CREATE TABLE users (id serial PRIMARY KEY NOT NULL, full_name text)")
    const schema = make({ declareSequences: false })
    const live = await readLiveSchema(connect(), schema)
    expect(live.removals).toEqual([])
    const steps = planMigration(connect(), live.before, schema).steps.map((s) => s.sql)
    expect(steps[0]).toBe('CREATE SCHEMA "billing"')
    expect(steps).toHaveLength(2)
    await applyMigration(connect(), live.before, schema)
    expect(diffSchemas((await readLiveSchema(connect(), schema)).before, schema)).toEqual([])
  })

  it("alters a sequence whose options changed, and reads it back unchanged", async () => {
    const schema = make()
    const db = connect(schema)
    await applyMigration(db, {}, schema)
    const next = make({
      sequences: {
        invoiceNo: sequence({ start: 1000, cache: 10 }),
        "billing.receipt_no": sequence({
          as: "integer",
          increment: 5,
          cycle: true,
          ownedBy: "billing.invoices.receiptNo",
        }),
      },
    })
    const live = await readLiveSchema(db, next)
    const steps = planMigration(db, live.before, next).steps.map((s) => s.sql)
    expect(steps).toEqual([
      'ALTER SEQUENCE "invoiceNo" CACHE 10',
      'ALTER SEQUENCE "billing"."receipt_no" INCREMENT BY 5',
    ])
    await applyMigration(db, live.before, next)
    expect(diffSchemas((await readLiveSchema(db, next)).before, next)).toEqual([])
    const row = (
      await pg.query(
        "SELECT cache_size, increment_by FROM pg_sequences WHERE sequencename IN ('invoiceNo', 'receipt_no') ORDER BY sequencename",
      )
    ).rows
    expect(row).toEqual([
      { cache_size: 10, increment_by: 1 },
      { cache_size: 1, increment_by: 5 },
    ])
  })

  it("lists sequences the schema lacks, but not those a serial column owns", async () => {
    const schema = make()
    const db = connect(schema)
    await applyMigration(db, {}, schema)
    await pg.exec("CREATE SEQUENCE billing.hand_made")
    const live = await readLiveSchema(db, schema)
    expect(live.removals).toEqual(["sequence billing.hand_made"])
    const steps = planMigration(db, live.before, schema, { allowDestructive: true }).steps
    expect(steps.map((s) => s.sql)).toEqual(['DROP SEQUENCE IF EXISTS "billing"."hand_made"'])
    expect(() => planMigration(db, live.before, schema)).toThrow("DROP SEQUENCE billing.hand_made")
  })

  it("leaves sequences alone when the schema does not declare any", async () => {
    const schema = make()
    await applyMigration(connect(schema), {}, schema)
    await pg.exec("CREATE SEQUENCE billing.hand_made")
    const live = await readLiveSchema(connect(), make({ declareSequences: false }))
    expect(live.removals).toEqual([])
  })

  it("does not read or touch a namespace the schema does not list", async () => {
    await pg.exec("CREATE SCHEMA other; CREATE TABLE other.t (id int); CREATE SEQUENCE other.s")
    const schema = make()
    const live = await readLiveSchema(connect(), schema)
    expect(live.removals).toEqual([])
    await applyMigration(connect(), live.before, schema)
    expect((await pg.query("SELECT 1 FROM other.t")).rows).toEqual([])
    const again = await readLiveSchema(connect(), schema)
    expect(again.removals).toEqual([])
    expect(diffSchemas(again.before, schema)).toEqual([])
  })

  it("drops tables, sequences and the namespace in that order", async () => {
    const schema = make()
    const db = connect(schema)
    await applyMigration(db, {}, schema)
    const empty = defineSchema({
      casing: "snake_case",
      tables: { users: { id: serial().primaryKey(), fullName: text() } },
    })
    const live = await readLiveSchema(db, make())
    const result = await applyMigration(db, live.before, empty, { allowDestructive: true })
    expect(result.statements[0]).toBe('DROP TABLE IF EXISTS "billing"."invoices"')
    expect(result.statements.slice(1, 3).toSorted()).toEqual([
      'DROP SEQUENCE IF EXISTS "billing"."receipt_no"',
      'DROP SEQUENCE IF EXISTS "invoiceNo"',
    ])
    expect(result.statements[3]).toBe('DROP SCHEMA IF EXISTS "billing"')
    expect(result.statements).toHaveLength(4)
    expect(await sequencesOf()).toEqual(["public.users_id_seq"])
    expect(
      (await pg.query("SELECT 1 FROM pg_namespace WHERE nspname = 'billing'")).rows,
    ).toHaveLength(0)
  })

  it("adds a column to a qualified table through the live reader", async () => {
    const schema = make({ declareSequences: false })
    const db = connect(schema)
    await applyMigration(db, {}, schema)
    const next = defineSchema({
      casing: "snake_case",
      schemas: ["billing"],
      tables: {
        users: { id: serial().primaryKey(), fullName: text() },
        "billing.invoices": {
          ...(schema.tables["billing.invoices"] as object),
          paidAt: text(),
        },
      },
    })
    const live = await readLiveSchema(db, next)
    const steps = planMigration(db, live.before, next).steps.map((s) => s.sql)
    expect(steps).toEqual(['ALTER TABLE "billing"."invoices" ADD COLUMN "paid_at" text'])
  })

  it("MySQL and SQLite refuse to read a schema with namespaces", async () => {
    const db = sumak({ dialect: sqliteDialect(), schema: make() })
    await expect(readLiveSchema(db, make({ declareSequences: false }))).rejects.toThrow(
      UnsupportedDialectFeatureError,
    )
  })
})

describe("introspecting several namespaces", () => {
  it("writes the namespaces, qualified keys and the sequences no column owns", async () => {
    await pg.exec(`
      CREATE SCHEMA billing;
      CREATE TABLE users (id serial PRIMARY KEY, full_name text);
      CREATE TABLE billing.invoices (
        id serial PRIMARY KEY,
        customer_id integer REFERENCES users (id),
        previous_id integer REFERENCES billing.invoices (id)
      );
      CREATE TABLE audit_log (invoice_id integer);
      CREATE SEQUENCE billing.invoice_no START WITH 1000;
      CREATE SEQUENCE billing.receipt_no AS integer INCREMENT BY 2 CYCLE;
    `)
    const driver = pgliteDriver(pg)
    const schema = await introspectPg(driver, { schema: ["public", "billing"] })
    expect(schema.schemas).toEqual(["billing"])
    expect(schema.tables.map((t) => [t.schema, t.name])).toEqual([
      [undefined, "audit_log"],
      [undefined, "users"],
      ["billing", "invoices"],
    ])
    const code = generateSchemaCode(schema)
    expect(code).toContain('schemas: ["billing"],')
    expect(code).toContain('"billing.invoices": {')
    expect(code).toContain('.references("users", "id")')
    expect(code).toContain('.references("billing.invoices", "id")')
    expect(code).toContain('"billing.invoice_no": sequence({ start: 1000 }),')
    expect(code).toContain(
      '"billing.receipt_no": sequence({ as: "integer", increment: 2, cycle: true }),',
    )
    expect(code).not.toContain("invoices_id_seq")
    expect(code).toContain("import { ")
    expect(code).toMatch(/import \{[^}]*\bsequence\b[^}]*\} from "sumak"/)
  })

  it("one namespace as a string reads as before", async () => {
    await pg.exec("CREATE SCHEMA billing; CREATE TABLE billing.invoices (id int)")
    const schema = await introspectPg(pgliteDriver(pg), { schema: "billing" })
    expect(schema.schemas).toBeUndefined()
    expect(schema.sequences).toBeUndefined()
    expect(generateSchemaCode(schema)).not.toContain("schemas:")
  })
})
