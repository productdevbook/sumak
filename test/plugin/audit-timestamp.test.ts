import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { AuditTimestampPlugin } from "../../src/plugin/audit-timestamp.ts"
import { serial, text, timestamptz } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

describe("AuditTimestampPlugin", () => {
  const db = sumak({
    dialect: pgDialect(),
    plugins: [new AuditTimestampPlugin({ tables: ["users"] })],
    schema: defineSchema({
      tables: {
        users: {
          id: serial().primaryKey(),
          name: text().notNull(),
          created_at: timestamptz(),
          updated_at: timestamptz(),
        },
      },
    }),
  })

  it("INSERT adds created_at and updated_at", () => {
    const q = db.insertInto("users").values({ name: "Alice" }).toSQL()
    expect(q.sql).toContain('"created_at"')
    expect(q.sql).toContain('"updated_at"')
    expect(q.sql).toContain("CURRENT_TIMESTAMP")
  })

  it("UPDATE adds updated_at = CURRENT_TIMESTAMP", () => {
    const q = db
      .update("users")
      .set({ name: "Bob" })
      .where(({ users }) => users.id.eq(1))
      .toSQL()
    expect(q.sql).toContain('"updated_at"')
    expect(q.sql).toContain("CURRENT_TIMESTAMP")
  })

  it("INSERT skips a stamp column the row already sets", () => {
    const q = db
      .insertInto("users")
      .values({ name: "Alice", updated_at: new Date(0) as any })
      .toSQL()
    expect(q.sql).toBe(
      'INSERT INTO "users" ("name", "updated_at", "created_at") VALUES ($1, $2, CURRENT_TIMESTAMP)',
    )
    expect(q.params).toEqual(["Alice", "1970-01-01T00:00:00.000Z"])
  })

  it("UPDATE skips updated_at when the call sets it", () => {
    const q = db
      .update("users")
      .set({ name: "Bob", updated_at: new Date(0) as any })
      .where(({ users }) => users.id.eq(1))
      .toSQL()
    expect(q.sql).toBe('UPDATE "users" SET "name" = $1, "updated_at" = $2 WHERE ("id" = $3)')
  })

  it("stamps a column that a $defaultFn or $onUpdate leaves alone, and not one they set", () => {
    const withFns = sumak({
      dialect: pgDialect(),
      plugins: [new AuditTimestampPlugin({ tables: ["users"] })],
      schema: defineSchema({
        tables: {
          users: {
            id: serial().primaryKey(),
            name: text().notNull(),
            created_at: timestamptz(),
            updated_at: timestamptz().$onUpdate(() => new Date(0)),
          },
        },
      }),
    })
    const q = withFns
      .update("users")
      .set({ name: "Bob" })
      .where(({ users }) => users.id.eq(1))
      .toSQL()
    expect(q.sql).toBe('UPDATE "users" SET "name" = $1, "updated_at" = $2 WHERE ("id" = $3)')
    expect(q.params).toEqual(["Bob", "1970-01-01T00:00:00.000Z", 1])
  })

  it("SELECT is not affected", () => {
    const q = db.selectFrom("users").select("id").toSQL()
    expect(q.sql).not.toContain("CURRENT_TIMESTAMP")
  })

  it("non-configured table is not affected", () => {
    const db2 = sumak({
      dialect: pgDialect(),
      plugins: [new AuditTimestampPlugin({ tables: ["posts"] })],
      schema: defineSchema({
        tables: {
          users: { id: serial().primaryKey(), name: text().notNull() },
          posts: {
            id: serial().primaryKey(),
            created_at: timestamptz(),
            updated_at: timestamptz(),
          },
        },
      }),
    })
    const q = db2.insertInto("users").values({ name: "Alice" }).toSQL()
    expect(q.sql).not.toContain("created_at")
  })

  it("custom column names", () => {
    const db2 = sumak({
      dialect: pgDialect(),
      plugins: [
        new AuditTimestampPlugin({
          tables: ["users"],
          createdAt: "createdAt",
          updatedAt: "updatedAt",
        }),
      ],
      schema: defineSchema({
        tables: {
          users: {
            id: serial().primaryKey(),
            name: text().notNull(),
            createdAt: timestamptz(),
            updatedAt: timestamptz(),
          },
        },
      }),
    })
    const q = db2.insertInto("users").values({ name: "Alice" }).toSQL()
    expect(q.sql).toContain('"createdAt"')
    expect(q.sql).toContain('"updatedAt"')
  })

  describe("MERGE", () => {
    const mdb = sumak({
      dialect: pgDialect(),
      plugins: [new AuditTimestampPlugin({ tables: ["users"] })],
      schema: defineSchema({
        tables: {
          users: {
            id: serial().primaryKey(),
            name: text().notNull(),
            created_at: timestamptz(),
            updated_at: timestamptz(),
          },
          staging: { id: serial().primaryKey(), name: text().notNull() },
        },
      }),
    })

    it("WHEN MATCHED UPDATE appends updated_at = CURRENT_TIMESTAMP", () => {
      const q = mdb
        .mergeInto("users")
        .using("staging", "s", ({ users, s }) => users.id.eq(s.id))
        .whenMatched()
        .update({ name: "x" })
        .toSQL()
      expect(q.sql).toContain('"updated_at" = CURRENT_TIMESTAMP')
    })

    it("WHEN NOT MATCHED INSERT appends created_at + updated_at", () => {
      const q = mdb
        .mergeInto("users")
        .using("staging", "s", ({ users, s }) => users.id.eq(s.id))
        .whenNotMatched()
        .insert({ name: "Alice" })
        .toSQL()
      expect(q.sql).toContain('"created_at"')
      expect(q.sql).toContain('"updated_at"')
      // Both values appear in the INSERT tuple.
      expect((q.sql.match(/CURRENT_TIMESTAMP/g) ?? []).length).toBeGreaterThanOrEqual(2)
    })

    it("WHEN MATCHED DELETE is untouched (no set to stamp)", () => {
      const q = mdb
        .mergeInto("users")
        .using("staging", "s", ({ users, s }) => users.id.eq(s.id))
        .whenMatched()
        .delete()
        .toSQL()
      expect(q.sql).toContain("WHEN MATCHED THEN DELETE")
      expect(q.sql).not.toContain("updated_at")
    })

    it("does not double-stamp when caller already set updated_at in UPDATE", () => {
      const q = mdb
        .mergeInto("users")
        .using("staging", "s", ({ users, s }) => users.id.eq(s.id))
        .whenMatched()
        .update({ name: "x", updated_at: new Date(0) as any })
        .toSQL()
      // updated_at appears exactly once in the SET list (the caller's value).
      expect((q.sql.match(/"updated_at"/g) ?? []).length).toBe(1)
    })
  })
})

describe("AuditTimestampPlugin emits CURRENT_TIMESTAMP (portable)", () => {
  it("MSSQL INSERT uses CURRENT_TIMESTAMP, not NOW()", () => {
    const db = sumak({
      dialect: mssqlDialect(),
      plugins: [new AuditTimestampPlugin({ tables: ["users"] })],
      schema: defineSchema({
        tables: {
          users: {
            id: serial().primaryKey(),
            name: text(),
            created_at: timestamptz(),
            updated_at: timestamptz(),
          },
        },
      }),
    })
    const r = db
      .insertInto("users")
      .values({ name: "Ada" } as any)
      .toSQL()
    expect(r.sql).toContain("CURRENT_TIMESTAMP")
    expect(r.sql).not.toContain("NOW()")
  })

  it("SQLite UPDATE uses CURRENT_TIMESTAMP", () => {
    const db = sumak({
      dialect: sqliteDialect(),
      plugins: [new AuditTimestampPlugin({ tables: ["users"] })],
      schema: defineSchema({
        tables: {
          users: {
            id: serial().primaryKey(),
            name: text(),
            created_at: timestamptz(),
            updated_at: timestamptz(),
          },
        },
      }),
    })
    const r = db
      .update("users")
      .set({ name: "Bob" })
      .where(({ users }) => users.id.eq(1))
      .toSQL()
    expect(r.sql).toContain("CURRENT_TIMESTAMP")
    expect(r.sql).not.toContain("NOW()")
  })
})
