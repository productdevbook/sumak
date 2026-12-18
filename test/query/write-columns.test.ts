import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, jsonb, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), name: text().notNull(), meta: jsonb() },
    staging: { name: text().notNull() },
    ledger: {
      id: serial().primaryKey(),
      price: integer().notNull(),
      qty: integer().notNull(),
      total: integer().generatedAlwaysAs(sql`price * qty`, { stored: true }),
    },
  },
})

const dialects = {
  pg: pgDialect(),
  mysql: mysqlDialect(),
  sqlite: sqliteDialect(),
  mssql: mssqlDialect(),
} as const

describe.each(Object.entries(dialects))("write columns on %s", (_, dialect) => {
  const db = sumak({ dialect: dialect as never, schema }) as any

  it("insert refuses a column the table does not have", () => {
    expect(() => db.insertInto("users").values({ name: "a", is_admin: true })).toThrow(
      '"is_admin" is not a column of "users"',
    )
  })

  it("insert refuses it in any row of a batch", () => {
    expect(() =>
      db.insertInto("users").values([{ name: "a" }, { name: "b", is_admin: true }]),
    ).toThrow('"is_admin" is not a column of "users"')
  })

  it("update refuses a column the table does not have", () => {
    expect(() => db.update("users").set({ is_admin: true })).toThrow(
      '"is_admin" is not a column of "users"',
    )
    expect(() => db.update("users").set(() => ({ is_admin: true }))).toThrow(
      '"is_admin" is not a column of "users"',
    )
  })

  it("an inherited property name is not a column", () => {
    expect(() => db.insertInto("users").values({ name: "a", constructor: 1 })).toThrow(
      '"constructor" is not a column of "users"',
    )
  })

  it("set refuses a generated column and names it", () => {
    expect(() => db.update("ledger").set({ total: 1 })).toThrow(
      '"total" of "ledger" is generated and cannot be written',
    )
  })

  it("insert refuses a generated column and names it", () => {
    expect(() => db.insertInto("ledger").values({ price: 1, qty: 2, total: 2 })).toThrow(
      '"total" of "ledger" is generated and cannot be written',
    )
  })

  it("known columns compile as before", () => {
    const insert = db.insertInto("ledger").values({ price: 1, qty: 2 }).toSQL()
    expect(insert.params).toEqual([1, 2])
    const update = db.update("users").set({ name: "b" }).allRows().toSQL()
    expect(update.params).toEqual(["b"])
  })

  it("a table outside the schema is not checked", () => {
    const q = db.insertInto("cte_rows").values({ anything: 1 }).toSQL()
    expect(q.params).toEqual([1])
    const u = db.update("cte_rows").set({ anything: 1 }).allRows().toSQL()
    expect(u.params).toEqual([1])
  })
})

describe("write columns on the statements that also assign", () => {
  const db = sumak({ dialect: pgDialect(), schema }) as any

  it("the DO UPDATE assignments are checked", () => {
    expect(() =>
      db.insertInto("users").values({ name: "a" }).onConflict(["id"]).doUpdate({ is_admin: true }),
    ).toThrow('"is_admin" is not a column of "users"')
  })

  it("the MERGE branches are checked", () => {
    const merge = () =>
      db.mergeInto("users").using("staging", "s", ({ users, s }: any) => s.name.eq(users.name))
    expect(() => merge().whenMatched().update({ is_admin: true })).toThrow(
      '"is_admin" is not a column of "users"',
    )
    expect(() => merge().whenNotMatchedBySource().update({ is_admin: true })).toThrow(
      '"is_admin" is not a column of "users"',
    )
    expect(() => merge().whenNotMatched().insert({ is_admin: true })).toThrow(
      '"is_admin" is not a column of "users"',
    )
    expect(() =>
      merge()
        .whenNotMatched()
        .insert(() => ({ name: "x" })),
    ).not.toThrow()
  })
})
