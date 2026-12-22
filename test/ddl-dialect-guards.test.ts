import { describe, expect, it } from "vitest"

import { compileDDL, ddl } from "../src/ddl.ts"
import { mssqlDialect } from "../src/dialect/mssql.ts"
import { mysqlDialect } from "../src/dialect/mysql.ts"
import { pgDialect } from "../src/dialect/pg.ts"
import { sqliteDialect } from "../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../src/errors.ts"
import { DDLPrinter } from "../src/printer/ddl.ts"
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

describe("DROP VIEW / DROP INDEX CASCADE guards", () => {
  it("PG accepts DROP VIEW ... CASCADE", () => {
    const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })
    const r = compileDDL(db, ddl(db).dropView("v").cascade().build())
    expect(r.sql).toContain("CASCADE")
  })

  it("MySQL rejects DROP VIEW ... CASCADE", () => {
    const db = sumak({ dialect: mysqlDialect(), schema: defineSchema({ tables: {} }) })
    expect(() => compileDDL(db, ddl(db).dropView("v").cascade().build())).toThrow(
      UnsupportedDialectFeatureError,
    )
  })

  it("MSSQL rejects DROP VIEW ... CASCADE", () => {
    const db = sumak({ dialect: mssqlDialect(), schema: defineSchema({ tables: {} }) })
    expect(() => compileDDL(db, ddl(db).dropView("v").cascade().build())).toThrow(
      UnsupportedDialectFeatureError,
    )
  })

  it("MySQL rejects DROP INDEX ... CASCADE", () => {
    const db = sumak({ dialect: mysqlDialect(), schema: defineSchema({ tables: {} }) })
    expect(() => compileDDL(db, ddl(db).dropIndex("idx").on("t").cascade().build())).toThrow(
      UnsupportedDialectFeatureError,
    )
  })
})

describe("CREATE VIEW dialect guards", () => {
  it("PG accepts OR REPLACE + asSelect", async () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
      }),
    })
    const sel = db.selectFrom("users").select("id").build()
    const r = compileDDL(db, ddl(db).createView("v").orReplace().asSelect(sel).build())
    expect(r.sql).toContain("CREATE OR REPLACE VIEW")
  })

  it("MSSQL rejects OR REPLACE (has no equivalent — use ALTER VIEW)", () => {
    const db = sumak({
      dialect: mssqlDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey() } } }),
    })
    const sel = db.selectFrom("users").select("id").build()
    expect(() => compileDDL(db, ddl(db).createView("v").orReplace().asSelect(sel).build())).toThrow(
      UnsupportedDialectFeatureError,
    )
  })

  it("SQLite rejects OR REPLACE (suggests DROP+CREATE)", () => {
    const db = sumak({
      dialect: sqliteDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey() } } }),
    })
    const sel = db.selectFrom("users").select("id").build()
    expect(() => compileDDL(db, ddl(db).createView("v").orReplace().asSelect(sel).build())).toThrow(
      UnsupportedDialectFeatureError,
    )
  })

  it("OR REPLACE + IF NOT EXISTS together throws (mutually exclusive)", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey() } } }),
    })
    const sel = db.selectFrom("users").select("id").build()
    expect(() =>
      compileDDL(db, ddl(db).createView("v").orReplace().ifNotExists().asSelect(sel).build()),
    ).toThrow(/mutually exclusive/)
  })
})

describe("MSSQL rejects CREATE … IF NOT EXISTS", () => {
  const node = {
    type: "create_table" as const,
    table: { type: "table_ref" as const, name: "users" },
    columns: [{ type: "column_definition" as const, name: "id", dataType: "INT" }],
    constraints: [],
    ifNotExists: true,
  }

  it("CREATE TABLE IF NOT EXISTS throws on MSSQL", () => {
    expect(() => new DDLPrinter("mssql").print(node)).toThrow(UnsupportedDialectFeatureError)
  })

  it("CREATE TABLE IF NOT EXISTS works on PG", () => {
    const r = new DDLPrinter("pg").print(node)
    expect(r.sql).toContain("IF NOT EXISTS")
  })

  it("CREATE INDEX IF NOT EXISTS throws on MSSQL", () => {
    const idx = {
      type: "create_index" as const,
      name: "idx_users_id",
      table: "users",
      columns: [{ column: "id" }],
      ifNotExists: true,
    }
    expect(() => new DDLPrinter("mssql").print(idx)).toThrow(UnsupportedDialectFeatureError)
  })
})
