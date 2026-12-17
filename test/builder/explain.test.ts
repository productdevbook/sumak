import { describe, expect, it } from "vitest"

import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      users: {
        id: serial().primaryKey(),
        name: text().notNull(),
      },
    },
  }),
})

describe("EXPLAIN", () => {
  it("basic EXPLAIN", () => {
    const q = db.selectFrom("users").select("id", "name").explain().toSQL()
    expect(q.sql).toMatch(/^EXPLAIN SELECT/)
  })

  it("EXPLAIN ANALYZE", () => {
    const q = db.selectFrom("users").select("id", "name").explain({ analyze: true }).toSQL()
    expect(q.sql).toMatch(/^EXPLAIN ANALYZE SELECT/)
  })

  it("EXPLAIN with FORMAT JSON", () => {
    const q = db.selectFrom("users").select("id", "name").explain({ format: "JSON" }).toSQL()
    expect(q.sql).toContain("EXPLAIN (FORMAT JSON)")
  })

  it("EXPLAIN ANALYZE with FORMAT", () => {
    const q = db
      .selectFrom("users")
      .select("id", "name")
      .explain({ analyze: true, format: "YAML" })
      .toSQL()
    expect(q.sql).toContain("EXPLAIN ANALYZE (FORMAT YAML)")
  })

  it("EXPLAIN in MySQL", () => {
    const mydb = sumak({
      dialect: mysqlDialect(),
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
      }),
    })
    const q = mydb.selectFrom("users").select("id").explain().toSQL()
    expect(q.sql).toMatch(/^EXPLAIN SELECT/)
  })

  it("EXPLAIN in SQLite", () => {
    const sldb = sumak({
      dialect: sqliteDialect(),
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
      }),
    })
    const q = sldb.selectFrom("users").select("id").explain().toSQL()
    expect(q.sql).toMatch(/^EXPLAIN SELECT/)
  })

  it("EXPLAIN preserves WHERE clause", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.id.eq(1))
      .explain()
      .toSQL()
    expect(q.sql).toContain("EXPLAIN")
    expect(q.sql).toContain("WHERE")
  })

  it("explain().build() returns ExplainNode", () => {
    const node = db.selectFrom("users").select("id").explain().build()
    expect(node.type).toBe("explain")
    expect(node.statement.type).toBe("select")
  })

  it("EXPLAIN INSERT", () => {
    const q = db.insertInto("users").values({ name: "Alice" }).explain().toSQL()
    expect(q.sql).toMatch(/^EXPLAIN INSERT/)
  })

  it("EXPLAIN UPDATE", () => {
    const q = db
      .update("users")
      .set({ name: "Bob" })
      .where(({ users }) => users.id.eq(1))
      .explain()
      .toSQL()
    expect(q.sql).toMatch(/^EXPLAIN UPDATE/)
  })

  it("EXPLAIN DELETE", () => {
    const q = db
      .deleteFrom("users")
      .where(({ users }) => users.id.eq(1))
      .explain()
      .toSQL()
    expect(q.sql).toMatch(/^EXPLAIN DELETE/)
  })

  it("EXPLAIN ANALYZE on INSERT", () => {
    const q = db.insertInto("users").values({ name: "Alice" }).explain({ analyze: true }).toSQL()
    expect(q.sql).toMatch(/^EXPLAIN ANALYZE INSERT/)
  })
})
