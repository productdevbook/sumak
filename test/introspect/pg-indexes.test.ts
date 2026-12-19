import { PGlite } from "@electric-sql/pglite"
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { sql } from "../../src/index.ts"
import { introspectPg } from "../../src/introspect/pg.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { IndexDef } from "../../src/schema/table.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "../integration/pglite-driver.ts"

let pg: PGlite

beforeAll(async () => {
  pg = new PGlite({ extensions: { pg_trgm } })
  await pg.waitReady
  await pg.exec("CREATE EXTENSION pg_trgm")
})

afterAll(async () => {
  await pg.close()
})

const schemaWith = (...indexes: IndexDef[]) =>
  defineSchema({
    casing: "snake_case",
    tables: {
      ix_people: defineTable(
        "ix_people",
        {
          id: serial().primaryKey(),
          emailAddr: text(),
          createdAt: integer(),
          fullName: text(),
        },
        { indexes },
      ),
    },
  })

async function indexesOf(): Promise<
  Awaited<ReturnType<typeof introspectPg>>["tables"][number]["indexes"]
> {
  const introspected = await introspectPg(pgliteDriver(pg))
  return introspected.tables.find((t) => t.name === "ix_people")!.indexes
}

describe("introspectPg — index options", () => {
  it("reads expression, opclass, INCLUDE, NULLS, COLLATE, WITH and WHERE back", async () => {
    const schema = schemaWith(
      {
        name: "ix_people_lower",
        columns: [
          { expression: sql`lower(email_addr)`, opclass: "text_pattern_ops" },
          { column: "createdAt", direction: "desc", nulls: "last" },
        ],
        include: ["fullName"],
        with: { fillfactor: 70 },
      },
      {
        name: "ix_people_name",
        unique: true,
        columns: [{ column: "fullName", collate: "C", nulls: "first" }],
        where: sql`email_addr IS NOT NULL`,
      },
      {
        name: "ix_people_plain",
        columns: ["emailAddr", { column: "createdAt", direction: "DESC" }],
      },
    )
    const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema })
    await applyMigration(db, {}, schema)

    const byName = Object.fromEntries((await indexesOf())!.map((i) => [i.name, i]))
    expect(byName["ix_people_lower"]).toEqual({
      name: "ix_people_lower",
      unique: false,
      columns: [
        { expression: "lower(email_addr)", opclass: "text_pattern_ops" },
        { column: "created_at", direction: "desc", nulls: "last" },
      ],
      include: ["full_name"],
      with: { fillfactor: 70 },
    })
    expect(byName["ix_people_name"]).toEqual({
      name: "ix_people_name",
      unique: true,
      columns: [{ column: "full_name", collate: "C", nulls: "first" }],
      where: "(email_addr IS NOT NULL)",
    })
    expect(byName["ix_people_plain"]!.columns).toEqual([
      "email_addr",
      { column: "created_at", direction: "desc" },
    ])

    const again = await applyMigration(db, schema, schema)
    expect(again.statements).toEqual([])
    expect(diffSchemas(schema, schema)).toEqual([])
  })

  it("a changed INCLUDE, opclass or WITH is replaced in the live database", async () => {
    await pg.exec("DROP TABLE IF EXISTS ix_people CASCADE")
    const before = schemaWith({
      name: "ix_people_c",
      columns: [{ column: "fullName", opclass: "text_pattern_ops" }],
      include: ["emailAddr"],
      with: { fillfactor: 70 },
    })
    const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema: before })
    await applyMigration(db, {}, before)
    const after = schemaWith({
      name: "ix_people_c",
      columns: ["fullName"],
      include: [],
      with: { fillfactor: 90 },
    })
    await applyMigration(db, before, after, { allowDestructive: true })
    const [index] = (await indexesOf())!
    expect(index).toEqual({
      name: "ix_people_c",
      unique: false,
      columns: ["full_name"],
      with: { fillfactor: 90 },
    })
  })

  it("keeps an index it cannot decompose as one expression and warns", async () => {
    await pg.exec("DROP TABLE IF EXISTS ix_people CASCADE")
    await pg.exec(`CREATE TABLE ix_people (id serial PRIMARY KEY, full_name text)`)
    await pg.exec(
      `CREATE INDEX ix_people_trgm ON ix_people USING gist (full_name gist_trgm_ops(siglen = 32))`,
    )
    const introspected = await introspectPg(pgliteDriver(pg))
    const index = introspected.tables.find((t) => t.name === "ix_people")!.indexes![0]!
    expect(index.using).toBe("gist")
    expect(index.columns).toEqual([{ expression: "full_name gist_trgm_ops (siglen='32')" }])
    expect(introspected.warnings).toEqual([
      'index "ix_people_trgm" on "ix_people" has operator class parameters; its columns are kept as one expression',
    ])
  })
})
