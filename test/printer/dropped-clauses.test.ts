import { describe, expect, it } from "vitest"

import { typedLit } from "../../src/ast/typed-expression.ts"
import { supportsFeature } from "../../src/dialect/features.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { sumak } from "../../src/sumak.ts"

const tables = {
  users: { id: serial().primaryKey(), name: text().notNull(), age: integer().nullable() },
}

const upsert = [{ column: "name" as const, value: typedLit("x") }]

describe("onDuplicateKeyUpdate is MySQL only", () => {
  it("MySQL prints it", () => {
    const db = sumak({ dialect: mysqlDialect(), tables })
    const q = db.insertInto("users").values({ name: "a" }).onDuplicateKeyUpdate(upsert).toSQL()
    expect(q.sql).toBe(
      "INSERT INTO `users` (`name`) VALUES (?) ON DUPLICATE KEY UPDATE `name` = 'x'",
    )
  })

  it.each([
    ["pg", pgDialect()],
    ["sqlite", sqliteDialect()],
    ["mssql", mssqlDialect()],
  ] as const)("%s throws instead of emitting a plain INSERT", (_name, dialect) => {
    const db = sumak({ dialect, tables })
    const build = () =>
      db.insertInto("users").values({ name: "a" }).onDuplicateKeyUpdate(upsert).toSQL()
    expect(build).toThrow(UnsupportedDialectFeatureError)
    expect(build).toThrow(/ON DUPLICATE KEY UPDATE/)
  })

  it("an empty list is not a clause and does not throw", () => {
    const db = sumak({ dialect: pgDialect(), tables })
    const q = db.insertInto("users").values({ name: "a" }).onDuplicateKeyUpdate([]).toSQL()
    expect(q.sql).toBe('INSERT INTO "users" ("name") VALUES ($1)')
  })
})

describe("FOR SYSTEM_TIME is gated to the dialects that have it", () => {
  it("MSSQL prints it", () => {
    const db = sumak({ dialect: mssqlDialect(), tables })
    expect(db.selectFrom("users").forSystemTime({ kind: "all" }).toSQL().sql).toBe(
      "SELECT * FROM [users] FOR SYSTEM_TIME ALL",
    )
  })

  it.each([
    ["pg", pgDialect()],
    ["mysql", mysqlDialect()],
    ["sqlite", sqliteDialect()],
  ] as const)("%s throws", (_name, dialect) => {
    const db = sumak({ dialect, tables })
    const build = () => db.selectFrom("users").forSystemTime({ kind: "all" }).toSQL()
    expect(build).toThrow(UnsupportedDialectFeatureError)
    expect(build).toThrow(/FOR SYSTEM_TIME/)
  })
})

describe("INSERT_OR_IGNORE feature table agrees with the printers", () => {
  it("lists only SQLite", () => {
    expect(supportsFeature("sqlite", "INSERT_OR_IGNORE")).toBe(true)
    expect(supportsFeature("mysql", "INSERT_OR_IGNORE")).toBe(false)
    expect(supportsFeature("pg", "INSERT_OR_IGNORE")).toBe(false)
    expect(supportsFeature("mssql", "INSERT_OR_IGNORE")).toBe(false)
  })

  it("SQLite prints INSERT OR IGNORE and the others throw", () => {
    const sqlite = sumak({ dialect: sqliteDialect(), tables })
    expect(sqlite.insertInto("users").values({ name: "a" }).orIgnore().toSQL().sql).toBe(
      'INSERT OR IGNORE INTO "users" ("name") VALUES (?)',
    )
    for (const dialect of [mysqlDialect(), pgDialect(), mssqlDialect()]) {
      const db = sumak({ dialect, tables })
      expect(() => db.insertInto("users").values({ name: "a" }).orIgnore().toSQL()).toThrow(
        UnsupportedDialectFeatureError,
      )
    }
  })
})
