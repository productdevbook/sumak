import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { multiTenant } from "../../src/plugin/factories.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { sumak } from "../../src/sumak.ts"

const tables = {
  orders: { id: serial().primaryKey(), tenant_id: integer().defaultTo(0), note: text() },
}

describe("db.printer()", () => {
  it("runs the plugin pipeline, so compile(db.printer()) is filtered like toSQL()", () => {
    const db = sumak({
      dialect: pgDialect(),
      plugins: [multiTenant({ tables: ["orders"], tenantId: () => 7 })],
      tables,
    })
    const query = db.selectFrom("orders").select("id")
    const viaPrinter = query.compile(db.printer())
    expect(viaPrinter).toEqual(query.toSQL())
    expect(viaPrinter.sql).toBe('SELECT "id" FROM "orders" WHERE ("tenant_id" = $1)')
    expect(viaPrinter.params).toEqual([7])
  })

  it("covers writes too", () => {
    const db = sumak({
      dialect: pgDialect(),
      plugins: [multiTenant({ tables: ["orders"], tenantId: () => 7 })],
      tables,
    })
    const insert = db.insertInto("orders").values({ note: "a" })
    expect(insert.compile(db.printer())).toEqual(insert.toSQL())
    expect(insert.compile(db.printer()).params).toContain(7)
  })

  it("runs the pipeline for hooks alone", () => {
    const db = sumak({ dialect: pgDialect(), tables })
    db.hook("query:after", ({ query }) => ({ ...query, sql: `/* hooked */ ${query.sql}` }))
    const query = db.selectFrom("orders").select("id")
    expect(query.compile(db.printer()).sql).toBe('/* hooked */ SELECT "id" FROM "orders"')
    expect(query.compile(db.printer())).toEqual(query.toSQL())
  })

  it("sees a hook registered after the printer was taken", () => {
    const db = sumak({ dialect: pgDialect(), tables })
    const printer = db.printer()
    const query = db.selectFrom("orders").select("id")
    expect(query.compile(printer).sql).toBe('SELECT "id" FROM "orders"')
    db.hook("query:after", ({ query }) => ({ ...query, sql: `/* late */ ${query.sql}` }))
    expect(query.compile(printer).sql).toBe('/* late */ SELECT "id" FROM "orders"')
  })

  it("applies the pipeline once: a hook fires once per statement", () => {
    const db = sumak({
      dialect: pgDialect(),
      plugins: [multiTenant({ tables: ["orders"], tenantId: () => 7 })],
      tables,
    })
    let before = 0
    let after = 0
    db.hook("query:before", () => {
      before++
    })
    db.hook("query:after", () => {
      after++
    })
    db.selectFrom("orders").select("id").compile(db.printer())
    expect([before, after]).toEqual([1, 1])
    db.selectFrom("orders").select("id").toSQL()
    expect([before, after]).toEqual([2, 2])
  })

  it("without plugins or hooks it prints exactly like the dialect printer", () => {
    const db = sumak({ dialect: pgDialect(), tables })
    const query = db.selectFrom("orders").select("id")
    expect(query.compile(db.printer())).toEqual(new PgPrinter().print(query.build()))
  })

  it("a result:transform hook alone does not change printing", () => {
    const db = sumak({ dialect: pgDialect(), tables })
    db.hook("result:transform", (rows) => rows)
    const query = db.selectFrom("orders").select("id")
    expect(query.compile(db.printer())).toEqual(new PgPrinter().print(query.build()))
  })

  it("coerceParam delegates to the dialect printer", () => {
    const db = sumak({ dialect: pgDialect(), tables })
    expect(db.printer().coerceParam(5n)).toEqual(new PgPrinter().coerceParam(5n))
  })

  it("toSQL() on a builder is unchanged by plugins", () => {
    const db = sumak({
      dialect: pgDialect(),
      plugins: [multiTenant({ tables: ["orders"], tenantId: () => 7 })],
      tables,
    })
    expect(db.selectFrom("orders").select("id").toSQL().sql).toBe(
      'SELECT "id" FROM "orders" WHERE ("tenant_id" = $1)',
    )
  })
})
