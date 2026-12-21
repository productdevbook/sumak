import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      users: {
        id: serial().primaryKey(),
        name: text().notNull(),
        dept: text().notNull(),
        salary: integer(),
      },
    },
  }),
})

describe("DISTINCT ON (PG)", () => {
  it("single column DISTINCT ON", () => {
    const q = db
      .selectFrom("users")
      .selectAll()
      .distinctOn("dept")
      .orderBy("dept")
      .orderBy("salary", "DESC")
      .toSQL()
    expect(q.sql).toContain('DISTINCT ON ("dept")')
    expect(q.sql).not.toContain("DISTINCT DISTINCT")
  })

  it("multi-column DISTINCT ON", () => {
    const q = db.selectFrom("users").select("id", "name").distinctOn("dept", "name").toSQL()
    expect(q.sql).toContain('DISTINCT ON ("dept", "name")')
  })

  it("MySQL throws on DISTINCT ON without an orderBy() of its keys", () => {
    const mydb = sumak({
      dialect: mysqlDialect(),
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), dept: text().notNull() } },
      }),
    })
    expect(() => mydb.selectFrom("users").select("id").distinctOn("dept").toSQL()).toThrow(
      "DISTINCT ON",
    )
  })

  it("SQLite throws on DISTINCT ON without an orderBy() of its keys", () => {
    const sldb = sumak({
      dialect: sqliteDialect(),
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), dept: text().notNull() } },
      }),
    })
    expect(() => sldb.selectFrom("users").select("id").distinctOn("dept").toSQL()).toThrow(
      "DISTINCT ON",
    )
  })

  it("MSSQL throws on DISTINCT ON without an orderBy() of its keys", () => {
    const msdb = sumak({
      dialect: mssqlDialect(),
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), dept: text().notNull() } },
      }),
    })
    expect(() => msdb.selectFrom("users").select("id").distinctOn("dept").toSQL()).toThrow(
      "DISTINCT ON",
    )
  })
})
