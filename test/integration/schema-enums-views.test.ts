import type { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { createView } from "../../src/builder/ddl/create-view.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import { ColumnBuilder, integer, serial } from "../../src/schema/column.ts"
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

const members = {
  id: serial().primaryKey(),
  role: new ColumnBuilder<string>("sev_role").notNull(),
  score: integer(),
}
const probe = sumak({ dialect: pgDialect(), tables: { sev_members: members } })

const schemaA = defineSchema({
  tables: { sev_members: members },
  enums: { sev_role: ["admin", "member"] },
  views: {
    sev_admins: createView("sev_admins")
      .asSelect(probe.selectFrom("sev_members").select("id", "role").build())
      .build(),
  },
})

const schemaB = defineSchema({
  tables: { sev_members: members },
  enums: { sev_role: ["owner", "admin", "member", "guest"] },
  views: {
    sev_admins: createView("sev_admins")
      .asSelect(probe.selectFrom("sev_members").select("id").build())
      .build(),
  },
})

describe("schema enums and views — pglite", () => {
  it("applies schema A, then diffs to B", async () => {
    const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema: schemaA })
    await applyMigration(db, {}, schemaA)
    await pg.query("INSERT INTO sev_members (role) VALUES ('admin')")

    const labels = async () =>
      (
        await pg.query<{ enumlabel: string }>(
          `SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
           WHERE t.typname = 'sev_role' ORDER BY e.enumsortorder`,
        )
      ).rows.map((r) => r.enumlabel)
    expect(await labels()).toEqual(["admin", "member"])

    await applyMigration(db, schemaA, schemaB)

    expect(await labels()).toEqual(["owner", "admin", "member", "guest"])
    const cols = await pg.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'sev_admins' ORDER BY ordinal_position`,
    )
    expect(cols.rows.map((r) => r.column_name)).toEqual(["id"])
    const rows = await pg.query("SELECT * FROM sev_admins")
    expect(rows.rows).toHaveLength(1)
  })

  it("drops a removed view and enum with allowDestructive", async () => {
    const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema: schemaA })
    await applyMigration(db, {}, schemaA)
    await applyMigration(db, schemaA, defineSchema({ tables: {} }), { allowDestructive: true })
    const rel = await pg.query(
      `SELECT 1 FROM pg_class WHERE relname IN ('sev_admins', 'sev_members')`,
    )
    const typ = await pg.query(`SELECT 1 FROM pg_type WHERE typname = 'sev_role'`)
    expect(rel.rows).toHaveLength(0)
    expect(typ.rows).toHaveLength(0)
  })
})
