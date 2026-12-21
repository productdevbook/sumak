import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { coalesce } from "../../src/query/functions.ts"
import { sql } from "../../src/query/sql.ts"
import { jsonb, serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({ tables: { docs: { id: serial().primaryKey(), data: jsonb() } } }),
})

const shaped = { node: { type: "document", children: [] } }

describe("a JSON value with a node key is a value, not an expression", () => {
  it("is bound by set()", () => {
    const q = db
      .update("docs")
      .set({ data: shaped })
      .where(({ docs }) => docs.id.eq(1))
      .toSQL()
    expect(q.sql).toBe('UPDATE "docs" SET "data" = $1 WHERE ("id" = $2)')
    expect(q.params).toEqual([JSON.stringify(shaped), 1])
  })

  it("is bound by values()", () => {
    const q = db.insertInto("docs").values({ data: shaped }).toSQL()
    expect(q.sql).toBe('INSERT INTO "docs" ("data") VALUES ($1)')
    expect(q.params).toEqual([JSON.stringify(shaped)])
  })

  it("is bound as a function argument", () => {
    const q = db
      .selectFrom("docs")
      .select(({ docs }) => ({ d: coalesce(docs.data, sql.json(shaped)) }))
      .toSQL()
    expect(q.sql).toBe('SELECT COALESCE("data", $1::jsonb) AS "d" FROM "docs"')
    expect(q.params).toEqual([JSON.stringify(shaped)])
  })

  it("is refused as a bare parameter", () => {
    expect(() =>
      db
        .selectFrom("docs")
        .select(({ docs }) => ({ d: coalesce(docs.data, shaped) }))
        .toSQL(),
    ).toThrow("unsupported type object")
  })
})
