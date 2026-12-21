import Database from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { multiTenant, softDelete } from "../../src/index.ts"
import { not } from "../../src/query/expression.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sqliteDialect } from "../../src/sqlite.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    docs: {
      id: serial().primaryKey(),
      tenant_id: integer().notNull(),
      name: text(),
      deleted_at: text(),
    },
  },
})

function setup() {
  const raw = new Database(":memory:")
  raw.exec(`
    CREATE TABLE docs (id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL, name TEXT, deleted_at TEXT);
    INSERT INTO docs VALUES (1, 8, 'other', NULL), (2, 7, 'own', NULL), (3, 7, 'gone', '2024-01-01');
  `)
  const db = sumak({
    dialect: sqliteDialect(),
    driver: betterSqlite3Driver(raw),
    schema,
    plugins: [
      multiTenant({ tables: ["docs"], tenantId: () => 7 }),
      softDelete({ tables: ["docs"] }),
    ],
  })
  const names = () => raw.prepare("SELECT name FROM docs ORDER BY id").pluck().all()
  return { db, names }
}

const either = () => sql<boolean>`id = 1 OR id = 2 OR id = 3`

describe("raw SQL holding an OR, next to a predicate a plugin adds", () => {
  it("SELECT reads only the tenant's live rows", async () => {
    const { db } = setup()
    const rows = await db.selectFrom("docs").select("name").where(either).many()
    expect(rows).toEqual([{ name: "own" }])
  })

  it("sql.unsafe is grouped as well", async () => {
    const { db } = setup()
    const rows = await db
      .selectFrom("docs")
      .select("name")
      .where(() => sql.unsafe<boolean>("id = 1 OR id = 2 OR id = 3"))
      .many()
    expect(rows).toEqual([{ name: "own" }])
  })

  it("UPDATE and DELETE write only the tenant's rows", async () => {
    const { db, names } = setup()
    await db.update("docs").set({ name: "x" }).where(either).exec()
    expect(names()).toEqual(["other", "x", "gone"])
    await db.deleteFrom("docs").where(either).exec()
    expect(names()).toEqual(["other"])
  })
})

describe("raw SQL holding an OR, next to other predicates", () => {
  it("keeps its own grouping under AND and NOT", async () => {
    const { db } = setup()
    const and = await db
      .selectFrom("docs")
      .select("name")
      .where(({ docs }) => either().and(docs.id.eq(99)))
      .many()
    expect(and).toEqual([])
    const negated = await db
      .selectFrom("docs")
      .select("name")
      .where(() => not(sql<boolean>`id = 1 OR id = 2`))
      .many()
    expect(negated).toEqual([])
  })
})
