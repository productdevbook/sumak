import { describe, expect, expectTypeOf, it } from "vitest"

import type { PlaceholderMarker } from "../../src/builder/compiled.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { boolean, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), name: text().notNull(), active: boolean().defaultTo(true) },
  },
})

describe("TypedUpdateBuilder orderBy / limit", () => {
  it("mysql compiles UPDATE ... ORDER BY ... LIMIT", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db.update("users").set({ active: false }).allRows().orderBy("id").limit(10).toSQL()
    expect(q.sql).toBe("UPDATE `users` SET `active` = ? ORDER BY `id` ASC LIMIT ?")
    expect(q.params).toEqual([false, 10])
  })

  it("orderBy accepts a direction and accumulates", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db
      .update("users")
      .set({ active: false })
      .allRows()
      .orderBy("name", "DESC")
      .orderBy("id")
      .toSQL()
    expect(q.sql).toContain("ORDER BY `name` DESC, `id` ASC")
  })

  it("sqlite compiles UPDATE ... ORDER BY ... LIMIT", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    const q = db.update("users").set({ active: false }).allRows().orderBy("id").limit(1).toSQL()
    expect(q.sql).toBe('UPDATE "users" SET "active" = ? ORDER BY "id" ASC LIMIT ?')
    expect(q.params).toEqual([0, 1])
  })

  it("pg selects the rows in a CTE and needs a limit", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const qb = db.update("users").set({ active: false }).allRows()
    expect(qb.limit(1).toSQL().sql).toBe(
      'WITH "sumak_rows" AS MATERIALIZED (SELECT "id" FROM "users" LIMIT $1 FOR UPDATE) UPDATE "users" SET "active" = $2 WHERE ("id") IN (SELECT "id" FROM "sumak_rows")',
    )
    expect(() => qb.orderBy("id").toSQL()).toThrow(UnsupportedDialectFeatureError)
  })

  it("mssql selects the rows in a CTE and needs a limit", () => {
    const db = sumak({ dialect: mssqlDialect(), schema })
    const qb = db.update("users").set({ active: false }).allRows()
    expect(qb.limit(1).toSQL().sql).toBe(
      "WITH [sumak_rows] AS (SELECT TOP (@p0) * FROM [users]) UPDATE [sumak_rows] SET [active] = @p1",
    )
    expect(() => qb.orderBy("id").toSQL()).toThrow(UnsupportedDialectFeatureError)
  })

  it("pg UPDATE without ORDER BY / LIMIT still compiles", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    expect(db.update("users").set({ active: false }).allRows().toSQL().sql).toBe(
      'UPDATE "users" SET "active" = $1',
    )
  })

  it("orderBy takes only the table's columns", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const qb = db.update("users").set({ active: false }).allRows()
    expectTypeOf(qb.orderBy).toBeCallableWith("id")
    expectTypeOf(qb.limit).parameter(0).toEqualTypeOf<number | PlaceholderMarker>()
    const bad = () => {
      // @ts-expect-error not a column of users
      qb.orderBy("missing")
    }
    expect(bad).toBeTypeOf("function")
  })
})
