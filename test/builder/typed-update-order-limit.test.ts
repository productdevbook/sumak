import { describe, expect, expectTypeOf, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { boolean, serial, text } from "../../src/schema/column.ts"
import { sumak } from "../../src/sumak.ts"

const tables = {
  users: { id: serial().primaryKey(), name: text().notNull(), active: boolean().defaultTo(true) },
}

describe("TypedUpdateBuilder orderBy / limit", () => {
  it("mysql compiles UPDATE ... ORDER BY ... LIMIT", () => {
    const db = sumak({ dialect: mysqlDialect(), tables })
    const q = db.update("users").set({ active: false }).orderBy("id").limit(10).toSQL()
    expect(q.sql).toBe("UPDATE `users` SET `active` = ? ORDER BY `id` ASC LIMIT 10")
    expect(q.params).toEqual([false])
  })

  it("orderBy accepts a direction and accumulates", () => {
    const db = sumak({ dialect: mysqlDialect(), tables })
    const q = db
      .update("users")
      .set({ active: false })
      .orderBy("name", "DESC")
      .orderBy("id")
      .toSQL()
    expect(q.sql).toContain("ORDER BY `name` DESC, `id` ASC")
  })

  it("sqlite compiles UPDATE ... ORDER BY ... LIMIT", () => {
    const db = sumak({ dialect: sqliteDialect(), tables })
    const q = db.update("users").set({ active: false }).orderBy("id").limit(1).toSQL()
    expect(q.sql).toBe('UPDATE "users" SET "active" = ? ORDER BY "id" ASC LIMIT 1')
  })

  it("pg throws UnsupportedDialectFeatureError", () => {
    const db = sumak({ dialect: pgDialect(), tables })
    expect(() => db.update("users").set({ active: false }).limit(1).toSQL()).toThrow(
      UnsupportedDialectFeatureError,
    )
    expect(() => db.update("users").set({ active: false }).orderBy("id").toSQL()).toThrow(
      UnsupportedDialectFeatureError,
    )
  })

  it("mssql throws UnsupportedDialectFeatureError", () => {
    const db = sumak({ dialect: mssqlDialect(), tables })
    expect(() => db.update("users").set({ active: false }).limit(1).toSQL()).toThrow(
      UnsupportedDialectFeatureError,
    )
    expect(() => db.update("users").set({ active: false }).orderBy("id").toSQL()).toThrow(
      UnsupportedDialectFeatureError,
    )
  })

  it("pg UPDATE without ORDER BY / LIMIT still compiles", () => {
    const db = sumak({ dialect: pgDialect(), tables })
    expect(db.update("users").set({ active: false }).toSQL().sql).toBe(
      'UPDATE "users" SET "active" = $1',
    )
  })

  it("orderBy takes only the table's columns", () => {
    const db = sumak({ dialect: mysqlDialect(), tables })
    const qb = db.update("users").set({ active: false })
    expectTypeOf(qb.orderBy).parameter(0).toEqualTypeOf<"id" | "name" | "active">()
    expectTypeOf(qb.orderBy).returns.toEqualTypeOf<typeof qb>()
    expectTypeOf(qb.limit).parameter(0).toEqualTypeOf<number>()
    const bad = () => {
      // @ts-expect-error not a column of users
      qb.orderBy("missing")
    }
    expect(bad).toBeTypeOf("function")
  })
})
