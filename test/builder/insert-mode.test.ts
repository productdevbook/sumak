import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
})

describe("SQLite INSERT OR IGNORE / INSERT OR REPLACE", () => {
  const db = sumak({ dialect: sqliteDialect(), schema })

  it("INSERT OR IGNORE", () => {
    const q = db.insertInto("users").values({ name: "Alice" }).orIgnore().toSQL()
    expect(q.sql).toContain("INSERT OR IGNORE INTO")
    expect(q.sql).not.toContain("INSERT INSERT")
  })

  it("INSERT OR REPLACE", () => {
    const q = db.insertInto("users").values({ name: "Alice" }).orReplace().toSQL()
    expect(q.sql).toContain("INSERT OR REPLACE INTO")
  })

  it("normal INSERT still works", () => {
    const q = db.insertInto("users").values({ name: "Alice" }).toSQL()
    expect(q.sql).toMatch(/^INSERT INTO/)
  })

  it("works in PG too", () => {
    const pgdb = sumak({ dialect: pgDialect(), schema })
    // `INSERT OR IGNORE` is SQLite-only syntax — non-SQLite dialects reject the node rather
    // than emit invalid SQL, and the method is a type error there.
    const query = pgdb.insertInto("users").values({ name: "Alice" })
    // @ts-expect-error orIgnore() is not available on pg
    const ignored = query.orIgnore()
    expect(() => ignored.toSQL()).toThrow(/Run on sqlite\./)
  })

  it("MySQL rejects .orIgnore() — suggests onDuplicateKeyUpdate", () => {
    const mydb = sumak({ dialect: mysqlDialect(), schema })
    const query = mydb.insertInto("users").values({ name: "Alice" })
    // @ts-expect-error orIgnore() is not available on mysql
    const ignored = query.orIgnore()
    expect(() => ignored.toSQL()).toThrow(/Run on sqlite\./)
  })
})

describe("INSERT OR IGNORE / REPLACE is SQLite-only — non-SQLite dialects reject", () => {
  it("SQLite still emits `INSERT OR IGNORE`", () => {
    const db = sumak({
      dialect: sqliteDialect(),
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
      }),
    })
    const q = db.insertInto("users").values({ name: "Alice" }).orIgnore().toSQL()
    expect(q.sql).toContain("INSERT OR IGNORE")
  })

  it("MySQL throws UnsupportedDialectFeatureError", () => {
    const db = sumak({
      dialect: mysqlDialect(),
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
      }),
    })
    // @ts-expect-error INSERT OR IGNORE is not available on mysql
    expect(() => db.insertInto("users").values({ name: "Alice" }).orIgnore().toSQL()).toThrow(
      UnsupportedDialectFeatureError,
    )
  })

  it("PG throws UnsupportedDialectFeatureError with a helpful message", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
      }),
    })
    // @ts-expect-error INSERT OR IGNORE is not available on pg
    expect(() => db.insertInto("users").values({ name: "Alice" }).orIgnore().toSQL()).toThrow(
      /onConflict/,
    )
  })

  it("MSSQL throws UnsupportedDialectFeatureError", () => {
    const db = sumak({
      dialect: mssqlDialect(),
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
      }),
    })
    // @ts-expect-error INSERT OR IGNORE is not available on mssql
    expect(() => db.insertInto("users").values({ name: "Alice" }).orIgnore().toSQL()).toThrow(
      UnsupportedDialectFeatureError,
    )
  })
})
