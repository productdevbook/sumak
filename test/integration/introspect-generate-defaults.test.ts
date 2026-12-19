import { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { generateSchemaCode, introspectPg } from "../../src/introspect/index.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import { sql } from "../../src/query/sql.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import * as schemaFactories from "../../src/schema/index.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

// introspect → generate → evaluate the generated code → apply it to a
// fresh database → introspect again: defaults and constraints must match.

let source: PGlite
let target: PGlite

beforeAll(async () => {
  source = await sharedPglite()
  target = new PGlite()
  await source.exec(`
    CREATE TABLE gd_items (
      id serial PRIMARY KEY,
      label text NOT NULL DEFAULT 'none',
      code varchar(10) NOT NULL DEFAULT 'a''b',
      qty integer NOT NULL DEFAULT 5,
      delta integer NOT NULL DEFAULT -3,
      ratio double precision NOT NULL DEFAULT 0.5,
      active boolean NOT NULL DEFAULT true,
      note text DEFAULT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      day date NOT NULL DEFAULT CURRENT_DATE,
      token uuid NOT NULL DEFAULT gen_random_uuid(),
      tag text NOT NULL DEFAULT lower('X') || 'y'
    );
    CREATE TABLE gd_lines (
      order_id integer NOT NULL,
      sku text NOT NULL,
      qty integer NOT NULL DEFAULT 1,
      PRIMARY KEY (order_id, sku),
      CONSTRAINT ck_gd_lines_qty CHECK (qty > 0)
    );
  `)
})

afterAll(async () => {
  await source?.close()
  await target?.close()
})

function evaluate(code: string): Record<string, unknown> {
  const body = code.replace(/^export const \w+ = /m, "return ").replace(/ as const\s*$/, "")
  const names = Object.keys(schemaFactories)
  return new Function(...names, "sql", body)(...names.map((n) => (schemaFactories as any)[n]), sql)
}

describe("generateSchemaCode defaults and constraints — pglite roundtrip", () => {
  it("generates the mapped forms and leaves the unmapped one as a TODO", async () => {
    const code = generateSchemaCode(await introspectPg(pgliteDriver(source)), {
      includeImport: false,
    })
    expect(code).toContain('label: text().notNull().defaultTo("none"),')
    expect(code).toContain('code: varchar().notNull().defaultTo("a\'b"),')
    expect(code).toContain("qty: integer().notNull().defaultTo(5),")
    expect(code).toContain("delta: integer().notNull().defaultTo(-3),")
    expect(code).toContain("ratio: doublePrecision().notNull().defaultTo(0.5),")
    expect(code).toContain("active: boolean().notNull().defaultTo(true),")
    expect(code).toContain("note: text(),")
    expect(code).toContain("createdAt: timestamptz().notNull().defaultTo(sql`now()`),")
    expect(code).toContain("day: date().notNull().defaultTo(sql`CURRENT_DATE`),")
    expect(code).toContain("token: uuid().notNull().defaultTo(sql`gen_random_uuid()`),")
    expect(code).toMatch(/tag: text\(\)\.notNull\(\), \/\/ TODO: DEFAULT .*lower/)
    expect(code).toContain('gd_lines: defineTable("gd_lines", {')
    expect(code).toContain('primaryKey: { name: "gd_lines_pkey", columns: ["orderId", "sku"] },')
    expect(code).toContain('casing: "snake_case"')
    expect(code).toContain('{ name: "ck_gd_lines_qty", expression: "qty > 0" },')
  })

  it("the generated schema recreates the same defaults and constraints", async () => {
    const before = await introspectPg(pgliteDriver(source))
    const tables = evaluate(generateSchemaCode(before, { includeImport: false })) as any

    const driver = pgliteDriver(target)
    const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: {} }) })
    await applyMigration(db, {}, tables)
    const after = await introspectPg(driver)

    const defaults = (s: typeof before, table: string) =>
      Object.fromEntries(
        s.tables.find((x) => x.name === table)!.columns.map((c) => [c.name, c.defaultExpression]),
      )
    const expected = defaults(before, "gd_items")
    delete expected["tag"]
    const actual = defaults(after, "gd_items")
    delete actual["tag"]
    expect(actual).toEqual(expected)
    expect(defaults(after, "gd_lines")).toEqual(defaults(before, "gd_lines"))

    const lines = after.tables.find((t) => t.name === "gd_lines")!
    expect(lines.constraints?.primaryKey?.columns).toEqual(["order_id", "sku"])
    expect(lines.constraints?.checks).toEqual([{ name: "ck_gd_lines_qty", expression: "qty > 0" }])
  })
})
