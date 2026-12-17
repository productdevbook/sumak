import { describe, expect, it } from "vitest"

import { supportsFeature } from "../../src/dialect/features.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const tables = {
  users: { id: serial().primaryKey(), name: text().notNull(), age: integer() },
}

describe("FOR SYSTEM_TIME is gated to the dialects that have it", () => {
  it("MSSQL prints it", () => {
    const db = sumak({ dialect: mssqlDialect(), schema: defineSchema({ tables }) })
    expect(db.selectFrom("users").forSystemTime({ kind: "all" }).toSQL().sql).toBe(
      "SELECT * FROM [users] FOR SYSTEM_TIME ALL",
    )
  })

  it.each([
    ["pg", pgDialect()],
    ["mysql", mysqlDialect()],
    ["sqlite", sqliteDialect()],
  ] as const)("%s throws", (_name, dialect) => {
    const db = sumak({ dialect, schema: defineSchema({ tables }) })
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
    const sqlite = sumak({ dialect: sqliteDialect(), schema: defineSchema({ tables }) })
    expect(sqlite.insertInto("users").values({ name: "a" }).orIgnore().toSQL().sql).toBe(
      'INSERT OR IGNORE INTO "users" ("name") VALUES (?)',
    )
    for (const dialect of [mysqlDialect(), pgDialect(), mssqlDialect()]) {
      const db = sumak({ dialect, schema: defineSchema({ tables }) })
      // @ts-expect-error INSERT OR IGNORE is not available on the other dialects
      expect(() => db.insertInto("users").values({ name: "a" }).orIgnore().toSQL()).toThrow(
        UnsupportedDialectFeatureError,
      )
    }
  })
})
