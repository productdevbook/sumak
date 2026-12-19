import { describe, expect, it } from "vitest"

import { generateDDL } from "../../src/builder/ddl/db.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidMigrationPlanError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import {
  DestructiveMigrationError,
  diffSchemas,
  MigrationRenameError,
} from "../../src/migrate/diff.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sequence } from "../../src/schema/sequence.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"

const dialects = {
  pg: pgDialect(),
  mssql: mssqlDialect(),
  mysql: mysqlDialect(),
  sqlite: sqliteDialect(),
} as const

const tables = {
  users: { id: serial().primaryKey(), fullName: text() },
  "billing.invoices": {
    id: serial().primaryKey(),
    invoiceNo: integer().notNull(),
    customerId: integer().references("users", "id"),
    previousId: integer().references("billing.invoices", "id"),
  },
}

const make = (
  options: {
    schemas?: string[]
    sequences?: Record<string, ReturnType<typeof sequence>>
    tables?: typeof tables
  } = {},
) =>
  defineSchema({
    casing: "snake_case",
    schemas: options.schemas ?? ["billing"],
    sequences: options.sequences ?? {
      invoiceNo: sequence({ start: 1000 }),
      "billing.receipt_no": sequence({
        as: "integer",
        increment: 2,
        ownedBy: "billing.invoices.invoiceNo",
      }),
    },
    tables: options.tables ?? tables,
  })

const plan = (dialect: SQLDialect, before: object, after: object, options = {}): string[] => {
  const db = sumak({ dialect: dialects[dialect], schema: defineSchema({ tables: {} }) })
  return planMigration(db, before as never, after as never, options).steps.map((s) => s.sql)
}

describe("a plan creates namespaces, sequences and tables in that order", () => {
  it("prints qualified names on PostgreSQL, with database names for every column", () => {
    expect(plan("pg", {}, make())).toEqual([
      'CREATE SCHEMA "billing"',
      'CREATE SEQUENCE "invoiceNo" START WITH 1000',
      'CREATE SEQUENCE "billing"."receipt_no" AS integer INCREMENT BY 2',
      'CREATE TABLE "users" ("id" serial PRIMARY KEY NOT NULL, "full_name" text)',
      'CREATE TABLE "billing"."invoices" ("id" serial PRIMARY KEY NOT NULL, "invoice_no" integer NOT NULL, "customer_id" integer REFERENCES "users"("id"), "previous_id" integer REFERENCES "billing"."invoices"("id"))',
      'ALTER SEQUENCE "billing"."receipt_no" OWNED BY "billing"."invoices"."invoice_no"',
    ])
  })

  it("SQL Server creates its schemas and qualifies its tables", () => {
    const steps = plan("mssql", {}, make({ sequences: {} }))
    expect(steps[0]).toBe("CREATE SCHEMA [billing]")
    expect(steps[2]).toMatch(/^CREATE TABLE \[billing\]\.\[invoices\] /)
    expect(steps[2]).toContain("REFERENCES [billing].[invoices]([id])")
  })

  it("generateDDL follows the same order", () => {
    const db = sumak({ dialect: pgDialect(), schema: make() })
    expect(generateDDL(db).map((q) => q.sql)).toEqual(plan("pg", {}, make()))
  })

  it("a table index and comment of a qualified table are qualified", () => {
    const schema = defineSchema({
      schemas: ["billing"],
      tables: {
        "billing.invoices": defineTable(
          "billing.invoices",
          { id: serial().primaryKey(), no: integer() },
          { indexes: [{ name: "invoices_no_idx", columns: ["no"] }], comment: "invoices" },
        ),
      },
    })
    expect(plan("pg", {}, schema)).toEqual([
      'CREATE SCHEMA "billing"',
      'CREATE TABLE "billing"."invoices" ("id" serial PRIMARY KEY NOT NULL, "no" integer)',
      'CREATE INDEX "invoices_no_idx" ON "billing"."invoices" ("no")',
      'COMMENT ON TABLE "billing"."invoices" IS \'invoices\'',
    ])
  })
})

describe("a plan drops in the reverse order", () => {
  const without = defineSchema({ casing: "snake_case", tables: { users: tables.users } })

  it("tables, then sequences, then the namespace", () => {
    expect(plan("pg", make(), without, { allowDestructive: true })).toEqual([
      'DROP TABLE IF EXISTS "billing"."invoices"',
      'DROP SEQUENCE IF EXISTS "billing"."receipt_no"',
      'DROP SEQUENCE IF EXISTS "invoiceNo"',
      'DROP SCHEMA IF EXISTS "billing"',
    ])
  })

  it("dropping a namespace is destructive", () => {
    const keep = make({ sequences: {}, tables: { users: tables.users } as never })
    expect(() => diffSchemas(keep, without)).toThrow(DestructiveMigrationError)
    expect(() => diffSchemas(keep, without)).toThrow("DROP SCHEMA billing")
  })

  it("dropping a sequence is destructive", () => {
    const before = make({
      sequences: { n: sequence() },
      schemas: [],
      tables: { users: tables.users } as never,
    })
    const after = make({ sequences: {}, schemas: [], tables: { users: tables.users } as never })
    expect(() => diffSchemas(before, after)).toThrow("DROP SEQUENCE n")
    expect(plan("pg", before, after, { allowDestructive: true })).toEqual([
      'DROP SEQUENCE IF EXISTS "n"',
    ])
  })

  it("'ignore' leaves sequences and namespaces alone", () => {
    expect(plan("pg", make(), without, { allowDestructive: "ignore" })).toEqual([])
  })

  it("the plan marks itself destructive", () => {
    const db = sumak({ dialect: pgDialect(), schema: without })
    expect(planMigration(db, make(), without, { allowDestructive: true }).hasDestructiveSteps).toBe(
      true,
    )
  })
})

describe("a changed sequence is altered", () => {
  it("names only what differs", () => {
    const before = make()
    const after = make({
      sequences: {
        invoiceNo: sequence({ start: 1000, cache: 20, cycle: true }),
        "billing.receipt_no": sequence({
          as: "integer",
          increment: 2,
          ownedBy: "billing.invoices.invoiceNo",
        }),
      },
    })
    expect(plan("pg", before, after)).toEqual(['ALTER SEQUENCE "invoiceNo" CACHE 20 CYCLE'])
  })

  it("restores the default of a removed bound", () => {
    const before = make({ sequences: { n: sequence({ maxValue: 100 }) } })
    const after = make({ sequences: { n: sequence() } })
    expect(plan("pg", before, after)).toEqual(['ALTER SEQUENCE "n" NO MAXVALUE'])
  })

  it("a sequence stated with its defaults is not a change", () => {
    const before = make({ sequences: { n: sequence() } })
    const after = make({
      sequences: { n: sequence({ start: 1, increment: 1, cache: 1, as: "bigint" }) },
    })
    expect(plan("pg", before, after)).toEqual([])
  })

  it("a new owner is an ALTER SEQUENCE ... OWNED BY after the tables", () => {
    const before = make({ sequences: { "billing.n": sequence() } })
    const after = make({ sequences: { "billing.n": sequence({ ownedBy: "billing.invoices.id" }) } })
    expect(plan("pg", before, after)).toEqual([
      'ALTER SEQUENCE "billing"."n" OWNED BY "billing"."invoices"."id"',
    ])
    expect(plan("pg", after, before)).toEqual(['ALTER SEQUENCE "billing"."n" OWNED BY NONE'])
  })
})

describe("a qualified table in an existing database", () => {
  const next = {
    ...tables,
    "billing.invoices": { ...tables["billing.invoices"], paidAt: text() },
  }

  it("is altered under its namespace, columns by database name", () => {
    const steps = plan("pg", make({ sequences: {} }), make({ sequences: {}, tables: next }))
    expect(steps).toEqual(['ALTER TABLE "billing"."invoices" ADD COLUMN "paid_at" text'])
  })

  it("renames a column by the key of the table and the database name", () => {
    const before = defineSchema({
      casing: "snake_case",
      schemas: ["billing"],
      tables: { "billing.invoices": { id: serial().primaryKey(), oldNo: integer() } },
    })
    const after = defineSchema({
      casing: "snake_case",
      schemas: ["billing"],
      tables: { "billing.invoices": { id: serial().primaryKey(), newNo: integer() } },
    })
    expect(
      plan("pg", before, after, { renames: { columns: { "billing.invoices.old_no": "new_no" } } }),
    ).toEqual(['ALTER TABLE "billing"."invoices" RENAME COLUMN "old_no" TO "new_no"'])
    expect(() =>
      plan("pg", before, after, { renames: { columns: { "billing.invoices.nope": "new_no" } } }),
    ).toThrow(MigrationRenameError)
  })

  it("renames a table inside its namespace", () => {
    const before = defineSchema({
      schemas: ["billing"],
      tables: { "billing.bills": { id: serial().primaryKey() } },
    })
    const after = defineSchema({
      schemas: ["billing"],
      tables: { "billing.invoices": { id: serial().primaryKey() } },
    })
    expect(
      plan("pg", before, after, { renames: { tables: { "billing.bills": "billing.invoices" } } }),
    ).toEqual(['ALTER TABLE "billing"."bills" RENAME TO "invoices"'])
  })

  it("does not move a table to another namespace", () => {
    const before = defineSchema({
      schemas: ["billing", "crm"],
      tables: { "billing.bills": { id: serial().primaryKey() } },
    })
    const after = defineSchema({
      schemas: ["billing", "crm"],
      tables: { "crm.bills": { id: serial().primaryKey() } },
    })
    expect(() =>
      plan("pg", before, after, { renames: { tables: { "billing.bills": "crm.bills" } } }),
    ).toThrow(InvalidMigrationPlanError)
  })

  it("a column foreign key to a qualified table keeps one constraint name per table", () => {
    const before = defineSchema({
      casing: "snake_case",
      schemas: ["billing"],
      tables: { "billing.invoices": { id: serial().primaryKey(), customerId: integer() } },
    })
    const after = defineSchema({
      casing: "snake_case",
      schemas: ["billing"],
      tables: {
        "billing.invoices": {
          id: serial().primaryKey(),
          customerId: integer().references("billing.invoices", "id"),
        },
      },
    })
    expect(plan("pg", before, after)).toEqual([
      'ALTER TABLE "billing"."invoices" ADD CONSTRAINT "invoices_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "billing"."invoices" ("id")',
    ])
    expect(plan("pg", after, before, { allowDestructive: true })).toEqual([
      'ALTER TABLE "billing"."invoices" DROP CONSTRAINT "invoices_customer_id_fkey"',
    ])
  })
})

describe("MySQL and SQLite have no schemas inside a database", () => {
  it.each(["mysql", "sqlite"] as const)("%s throws for schemas", (dialect) => {
    expect(() => plan(dialect, {}, make({ sequences: {} }))).toThrow(UnsupportedDialectFeatureError)
    expect(() => plan(dialect, {}, make({ sequences: {} }))).toThrow(
      `schemas (namespaces) in a schema definition is not supported in ${dialect}`,
    )
  })

  it.each(["mysql", "sqlite"] as const)("%s throws for the DDL of a qualified key", (dialect) => {
    const plain = { "billing.invoices": { id: serial().primaryKey() } }
    expect(() => plan(dialect, {}, plain)).toThrow(
      `DDL for the schema-qualified table "billing.invoices" is not supported in ${dialect}`,
    )
  })

  it.each(["mysql", "sqlite", "mssql"] as const)("%s throws for sequences", (dialect) => {
    const schema = defineSchema({ sequences: { n: sequence() }, tables: { users: tables.users } })
    expect(() => plan(dialect, {}, schema)).toThrow(
      `sequences in a schema definition is not supported in ${dialect}`,
    )
    const db = sumak({ dialect: dialects[dialect], schema })
    expect(() => generateDDL(db)).toThrow(UnsupportedDialectFeatureError)
  })

  it("queries on a qualified key still print", () => {
    const db = sumak({ dialect: mysqlDialect(), schema: make({ sequences: {} }) })
    expect(db.selectFrom("billing.invoices").select("invoiceNo").toSQL().sql).toBe(
      "SELECT `invoice_no` AS `invoiceNo` FROM `billing`.`invoices`",
    )
  })
})
