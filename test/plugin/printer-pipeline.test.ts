import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { multiTenant } from "../../src/plugin/factories.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const tables = {
  orders: { id: serial().primaryKey(), tenant_id: integer().defaultTo(0), note: text() },
}

describe("the query pipeline behind toSQL()", () => {
  it("runs the plugin pipeline", () => {
    const db = sumak({
      dialect: pgDialect(),
      plugins: [multiTenant({ tables: ["orders"], tenantId: () => 7 })],
      schema: defineSchema({ tables: tables }),
    })
    const compiled = db.selectFrom("orders").select("id").toSQL()
    expect(compiled.sql).toBe('SELECT "id" FROM "orders" WHERE ("tenant_id" = $1)')
    expect(compiled.params).toEqual([7])
  })

  it("covers writes too", () => {
    const db = sumak({
      dialect: pgDialect(),
      plugins: [multiTenant({ tables: ["orders"], tenantId: () => 7 })],
      schema: defineSchema({ tables: tables }),
    })
    const insert = db.insertInto("orders").values({ note: "a" })
    expect(insert.toSQL().params).toContain(7)
  })

  it("runs the pipeline for hooks alone", () => {
    const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: tables }) })
    db.hook("query:after", ({ query }) => ({ ...query, sql: `/* hooked */ ${query.sql}` }))
    const query = db.selectFrom("orders").select("id")
    expect(query.toSQL().sql).toBe('/* hooked */ SELECT "id" FROM "orders"')
  })

  it("sees a hook registered after the query was built", () => {
    const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: tables }) })
    const query = db.selectFrom("orders").select("id")
    expect(query.toSQL().sql).toBe('SELECT "id" FROM "orders"')
    db.hook("query:after", ({ query }) => ({ ...query, sql: `/* late */ ${query.sql}` }))
    expect(query.toSQL().sql).toBe('/* late */ SELECT "id" FROM "orders"')
  })

  it("applies the pipeline once: a hook fires once per statement", () => {
    const db = sumak({
      dialect: pgDialect(),
      plugins: [multiTenant({ tables: ["orders"], tenantId: () => 7 })],
      schema: defineSchema({ tables: tables }),
    })
    let before = 0
    let after = 0
    db.hook("query:before", () => {
      before++
    })
    db.hook("query:after", () => {
      after++
    })
    db.selectFrom("orders").select("id").toSQL()
    expect([before, after]).toEqual([1, 1])
    db.selectFrom("orders").select("id").toSQL()
    expect([before, after]).toEqual([2, 2])
  })

  it("without plugins or hooks it prints exactly like the dialect printer", () => {
    const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: tables }) })
    const query = db.selectFrom("orders").select("id")
    expect(query.toSQL()).toEqual(new PgPrinter().print(query.build()))
  })

  it("a result:transform hook alone does not change printing", () => {
    const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: tables }) })
    db.hook("result:transform", (rows) => rows)
    const query = db.selectFrom("orders").select("id")
    expect(query.toSQL()).toEqual(new PgPrinter().print(query.build()))
  })
})
