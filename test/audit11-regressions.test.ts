import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../src/dialect/mssql.ts"
import { mysqlDialect } from "../src/dialect/mysql.ts"
import { pgDialect } from "../src/dialect/pg.ts"
import { sqliteDialect } from "../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../src/errors.ts"
import { serial, text, integer } from "../src/schema/column.ts"
import { defineSchema } from "../src/schema/define-schema.ts"
import { sumak } from "../src/sumak.ts"

describe("Audit #11 regressions", () => {
  describe("MySQL UPDATE RETURNING throws", () => {
    it("throws UnsupportedDialectFeatureError", () => {
      const db = sumak({
        dialect: mysqlDialect(),
        schema: defineSchema({
          tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
        }),
      })
      expect(() =>
        // @ts-expect-error RETURNING is not available on mysql
        db
          .update("users")
          .set({ name: "Bob" })
          .where(({ users }) => users.id.eq(1))
          .returning("id")
          .toSQL(),
      ).toThrow(UnsupportedDialectFeatureError)
    })

    it("PG UPDATE RETURNING still works", () => {
      const db = sumak({
        dialect: pgDialect(),
        schema: defineSchema({
          tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
        }),
      })
      const r = db
        .update("users")
        .set({ name: "Bob" })
        .where(({ users }) => users.id.eq(1))
        .returning("id")
        .toSQL()
      expect(r.sql).toContain("RETURNING")
    })
  })

  describe("distinctFrom dialect rewrites", () => {
    it("MySQL: distinctFrom → NOT (a <=> b)", () => {
      const db = sumak({
        dialect: mysqlDialect(),
        schema: defineSchema({ tables: { users: { id: serial().primaryKey(), age: integer() } } }),
      })
      const r = db
        .selectFrom("users")
        .where(({ users }) => users.age.distinctFrom(null))
        .select("id")
        .toSQL()
      expect(r.sql).toContain("<=>")
      expect(r.sql).toContain("NOT")
      expect(r.sql).not.toContain("IS DISTINCT FROM")
    })

    it("MySQL: distinctFrom(negate) → a <=> b", () => {
      const db = sumak({
        dialect: mysqlDialect(),
        schema: defineSchema({ tables: { users: { id: serial().primaryKey(), age: integer() } } }),
      })
      const r = db
        .selectFrom("users")
        .where(({ users }) => users.age.distinctFrom(null, { negate: true }))
        .select("id")
        .toSQL()
      expect(r.sql).toContain("<=>")
      expect(r.sql).not.toContain("IS NOT DISTINCT FROM")
    })

    it("SQLite: distinctFrom → IS NOT / IS (native null-safe)", () => {
      const db = sumak({
        dialect: sqliteDialect(),
        schema: defineSchema({ tables: { users: { id: serial().primaryKey(), age: integer() } } }),
      })
      const r = db
        .selectFrom("users")
        .where(({ users }) => users.age.distinctFrom(null))
        .select("id")
        .toSQL()
      expect(r.sql).toContain("IS NOT")
      expect(r.sql).not.toContain("DISTINCT FROM")
    })

    it("MSSQL: distinctFrom throws (no pre-2022 equivalent)", () => {
      const db = sumak({
        dialect: mssqlDialect(),
        schema: defineSchema({ tables: { users: { id: serial().primaryKey(), age: integer() } } }),
      })
      expect(() =>
        db
          .selectFrom("users")
          .where(({ users }) => users.age.distinctFrom(null))
          .select("id")
          .toSQL(),
      ).toThrow(UnsupportedDialectFeatureError)
    })

    it("PG: distinctFrom keeps native IS [NOT] DISTINCT FROM", () => {
      const db = sumak({
        dialect: pgDialect(),
        schema: defineSchema({ tables: { users: { id: serial().primaryKey(), age: integer() } } }),
      })
      const r = db
        .selectFrom("users")
        .where(({ users }) => users.age.distinctFrom(null))
        .select("id")
        .toSQL()
      expect(r.sql).toContain("IS DISTINCT FROM")
    })
  })

  describe("ILIKE per dialect", () => {
    it("MySQL: ILIKE is LIKE on both sides lower-cased", () => {
      const db = sumak({
        dialect: mysqlDialect(),
        schema: defineSchema({
          tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
        }),
      })
      expect(
        db
          .selectFrom("users")
          .where(({ users }) => users.name.like("%alice%", { insensitive: true }))
          .select("id")
          .toSQL().sql,
      ).toBe("SELECT `id` FROM `users` WHERE (LOWER(`name`) LIKE LOWER(?))")
    })

    it("SQLite: ILIKE throws (LIKE is ASCII case-insensitive by default)", () => {
      const db = sumak({
        dialect: sqliteDialect(),
        schema: defineSchema({
          tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
        }),
      })
      expect(() =>
        db
          .selectFrom("users")
          .where(({ users }) => users.name.like("%alice%", { insensitive: true }))
          .select("id")
          .toSQL(),
      ).toThrow(UnsupportedDialectFeatureError)
    })

    it("MSSQL: ILIKE is LIKE on both sides lower-cased", () => {
      const db = sumak({
        dialect: mssqlDialect(),
        schema: defineSchema({
          tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
        }),
      })
      expect(
        db
          .selectFrom("users")
          .where(({ users }) => users.name.like("%alice%", { insensitive: true }))
          .select("id")
          .toSQL().sql,
      ).toBe("SELECT [id] FROM [users] WHERE (LOWER([name]) LIKE LOWER(@p0))")
    })

    it("PG: ILIKE works natively", () => {
      const db = sumak({
        dialect: pgDialect(),
        schema: defineSchema({
          tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
        }),
      })
      const r = db
        .selectFrom("users")
        .where(({ users }) => users.name.like("%alice%", { insensitive: true }))
        .select("id")
        .toSQL()
      expect(r.sql).toContain("ILIKE")
    })
  })
})
