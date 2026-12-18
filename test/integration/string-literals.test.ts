import type { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import { ColumnBuilder, integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite

beforeAll(async () => {
  pg = await sharedPglite()
})

afterAll(async () => {
  await pg?.close()
})

describe("string literals with a backslash — pglite roundtrip", () => {
  it("a column default and an enum value read back as written", async () => {
    const tables = {
      sl_files: {
        id: integer().primaryKey(),
        path: text().notNull().defaultTo("C:\\temp\\it's"),
        kind: new ColumnBuilder<string>("sl_kind").notNull(),
      },
    }
    const schema = defineSchema({ tables, enums: { sl_kind: ["a\\b", "plain"] } })
    const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema })
    await applyMigration(db, {}, schema)

    const labels = await pg.query<{ enumlabel: string }>(
      `SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
       WHERE t.typname = 'sl_kind' ORDER BY e.enumsortorder`,
    )
    expect(labels.rows.map((r) => r.enumlabel)).toEqual(["a\\b", "plain"])

    await pg.query("INSERT INTO sl_files (id, kind) VALUES (1, 'a\\b')")
    const rows = await pg.query<{ path: string; kind: string }>(
      "SELECT path, kind FROM sl_files WHERE id = 1",
    )
    expect(rows.rows[0]).toEqual({ path: "C:\\temp\\it's", kind: "a\\b" })
  })
})
