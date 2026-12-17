import { describe, expect, it } from "vitest"

import { compileDDL, ddl } from "../src/ddl.ts"
import { mssqlDialect } from "../src/dialect/mssql.ts"
import { mysqlDialect } from "../src/dialect/mysql.ts"
import { pgDialect } from "../src/dialect/pg.ts"
import { sqliteDialect } from "../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../src/errors.ts"
import { integer, serial, text } from "../src/schema/column.ts"
import { defineSchema } from "../src/schema/define-schema.ts"
import { sumak } from "../src/sumak.ts"

describe("DDL dialect guards", () => {
  describe("DROP TABLE ... CASCADE", () => {
    it("PG supports CASCADE", () => {
      const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })
      const r = compileDDL(db, ddl(db).dropTable("t").cascade().build())
      expect(r.sql).toContain("CASCADE")
    })

    it("SQLite rejects CASCADE", () => {
      const db = sumak({ dialect: sqliteDialect(), schema: defineSchema({ tables: {} }) })
      expect(() => compileDDL(db, ddl(db).dropTable("t").cascade().build())).toThrow(
        UnsupportedDialectFeatureError,
      )
    })

    it("MSSQL rejects CASCADE", () => {
      const db = sumak({ dialect: mssqlDialect(), schema: defineSchema({ tables: {} }) })
      expect(() => compileDDL(db, ddl(db).dropTable("t").cascade().build())).toThrow(
        UnsupportedDialectFeatureError,
      )
    })
  })

  describe("TRUNCATE TABLE", () => {
    it("SQLite rejects TRUNCATE entirely (no TRUNCATE in SQLite)", () => {
      const db = sumak({ dialect: sqliteDialect(), schema: defineSchema({ tables: {} }) })
      expect(() => compileDDL(db, ddl(db).truncateTable("t").build())).toThrow(
        UnsupportedDialectFeatureError,
      )
    })

    it("PG accepts TRUNCATE ... RESTART IDENTITY CASCADE", () => {
      const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })
      const r = compileDDL(db, ddl(db).truncateTable("t").restartIdentity().cascade().build())
      expect(r.sql).toContain("RESTART IDENTITY")
      expect(r.sql).toContain("CASCADE")
    })

    it("MSSQL rejects RESTART IDENTITY (different mechanism — DBCC CHECKIDENT)", () => {
      const db = sumak({ dialect: mssqlDialect(), schema: defineSchema({ tables: {} }) })
      expect(() => compileDDL(db, ddl(db).truncateTable("t").restartIdentity().build())).toThrow(
        UnsupportedDialectFeatureError,
      )
    })

    it("MSSQL rejects CASCADE on TRUNCATE", () => {
      const db = sumak({ dialect: mssqlDialect(), schema: defineSchema({ tables: {} }) })
      expect(() => compileDDL(db, ddl(db).truncateTable("t").cascade().build())).toThrow(
        UnsupportedDialectFeatureError,
      )
    })

    it("MSSQL accepts bare TRUNCATE TABLE", () => {
      const db = sumak({ dialect: mssqlDialect(), schema: defineSchema({ tables: {} }) })
      const r = compileDDL(db, ddl(db).truncateTable("t").build())
      expect(r.sql).toContain("TRUNCATE TABLE")
    })

    it("MySQL rejects RESTART IDENTITY / CASCADE (use ALTER TABLE AUTO_INCREMENT)", () => {
      const db = sumak({ dialect: mysqlDialect(), schema: defineSchema({ tables: {} }) })
      expect(() => compileDDL(db, ddl(db).truncateTable("t").restartIdentity().build())).toThrow(
        UnsupportedDialectFeatureError,
      )
    })
  })

  describe("CREATE INDEX partial (WHERE)", () => {
    it("MySQL rejects partial indexes", () => {
      const db = sumak({
        dialect: mysqlDialect(),
        schema: defineSchema({ tables: { users: { id: serial().primaryKey(), age: integer() } } }),
      })
      const node = ddl(db)
        .createIndex("idx_adults")
        .on("users")
        .column("age")
        .where({ type: "raw", sql: "age > 18", params: [] })
        .build()
      expect(() => compileDDL(db, node)).toThrow(UnsupportedDialectFeatureError)
    })

    it("PG accepts partial indexes", () => {
      const db = sumak({
        dialect: pgDialect(),
        schema: defineSchema({ tables: { users: { id: serial().primaryKey(), age: integer() } } }),
      })
      const node = ddl(db)
        .createIndex("idx_adults")
        .on("users")
        .column("age")
        .where({ type: "raw", sql: "age > 18", params: [] })
        .build()
      const r = compileDDL(db, node)
      expect(r.sql).toContain("WHERE")
    })

    it("SQLite accepts partial indexes (3.8+)", () => {
      const db = sumak({
        dialect: sqliteDialect(),
        schema: defineSchema({
          tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
        }),
      })
      const node = ddl(db)
        .createIndex("idx_named")
        .on("users")
        .column("name")
        .where({ type: "raw", sql: "name IS NOT NULL", params: [] })
        .build()
      const r = compileDDL(db, node)
      expect(r.sql).toContain("WHERE")
    })
  })
})
