import type { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import { integer, serial } from "../../src/schema/column.ts"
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

describe("destructive step order — pglite", () => {
  it("drops two tables where one references the other", async () => {
    const before = {
      mdo_authors: { id: serial().primaryKey() },
      mdo_posts: {
        id: serial().primaryKey(),
        authorId: integer().references("mdo_authors", "id"),
      },
    }
    const db = sumak({
      dialect: pgDialect(),
      driver: pgliteDriver(pg),
      schema: defineSchema({ tables: {} }),
    })
    await applyMigration(db, {}, before)
    const result = await applyMigration(db, before, {}, { allowDestructive: true })
    expect(result.statements).toEqual([
      'DROP TABLE IF EXISTS "mdo_posts"',
      'DROP TABLE IF EXISTS "mdo_authors"',
    ])
  })

  it("drops a surviving table's foreign key together with the table it pointed at", async () => {
    const before = {
      mds_authors: { id: serial().primaryKey() },
      mds_posts: {
        id: serial().primaryKey(),
        authorId: integer().references("mds_authors", "id"),
      },
    }
    const after = { mds_posts: { id: serial().primaryKey(), authorId: integer() } }
    const db = sumak({
      dialect: pgDialect(),
      driver: pgliteDriver(pg),
      schema: defineSchema({ tables: {} }),
    })
    await applyMigration(db, {}, before)
    await applyMigration(db, before, after, { allowDestructive: true })
    const rows = await pg.query("SELECT to_regclass('mds_authors') AS t")
    expect((rows.rows[0] as { t: unknown }).t).toBeNull()
  })
})
