import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const tables = { users: { id: serial().primaryKey(), name: text() } }

describe("OFFSET without LIMIT", () => {
  it("pg keeps a bare OFFSET", () => {
    const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables }) })
    const q = db.selectFrom("users").select("id").orderBy("id").offset(1).toSQL()
    expect(q.sql).toBe('SELECT "id" FROM "users" ORDER BY "id" ASC OFFSET 1')
  })

  it("sqlite emits LIMIT -1", () => {
    const db = sumak({ dialect: sqliteDialect(), schema: defineSchema({ tables }) })
    const q = db.selectFrom("users").select("id").orderBy("id").offset(1).toSQL()
    expect(q.sql).toBe('SELECT "id" FROM "users" ORDER BY "id" ASC LIMIT -1 OFFSET 1')
  })

  it("mysql emits the maximum unsigned LIMIT", () => {
    const db = sumak({ dialect: mysqlDialect(), schema: defineSchema({ tables }) })
    const q = db.selectFrom("users").select("id").orderBy("id").offset(5).toSQL()
    expect(q.sql).toBe(
      "SELECT `id` FROM `users` ORDER BY `id` ASC LIMIT 18446744073709551615 OFFSET 5",
    )
  })

  it("mssql keeps OFFSET ... ROWS", () => {
    const db = sumak({ dialect: mssqlDialect(), schema: defineSchema({ tables }) })
    const q = db.selectFrom("users").select("id").orderBy("id").offset(5).toSQL()
    expect(q.sql).toBe("SELECT [id] FROM [users] ORDER BY [id] ASC OFFSET 5 ROWS")
  })

  it("an explicit LIMIT is left alone on sqlite and mysql", () => {
    const sq = sumak({ dialect: sqliteDialect(), schema: defineSchema({ tables }) })
    expect(sq.selectFrom("users").select("id").limit(3).offset(1).toSQL().sql).toBe(
      'SELECT "id" FROM "users" LIMIT 3 OFFSET 1',
    )
    const my = sumak({ dialect: mysqlDialect(), schema: defineSchema({ tables }) })
    expect(my.selectFrom("users").select("id").limit(3).offset(1).toSQL().sql).toBe(
      "SELECT `id` FROM `users` LIMIT 3 OFFSET 1",
    )
  })
})
