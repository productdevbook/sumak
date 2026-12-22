import { describe, expect, it } from "vitest"

import type { ExplainNode, SelectNode } from "../../src/ast/nodes.ts"
import { createSelectNode } from "../../src/ast/nodes.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { MssqlPrinter } from "../../src/printer/mssql.ts"
import { MysqlPrinter } from "../../src/printer/mysql.ts"
import { SqlitePrinter } from "../../src/printer/sqlite.ts"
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

describe("EXPLAIN dialect overrides", () => {
  const stmt: SelectNode = {
    ...createSelectNode(),
    columns: [{ type: "star" }],
    from: { type: "table_ref", name: "users" },
  }

  it("MSSQL EXPLAIN throws (no MSSQL equivalent)", () => {
    const node: ExplainNode = { type: "explain", statement: stmt }
    expect(() => new MssqlPrinter().print(node)).toThrow(UnsupportedDialectFeatureError)
  })

  it("SQLite EXPLAIN ANALYZE throws", () => {
    const node: ExplainNode = { type: "explain", statement: stmt, analyze: true }
    expect(() => new SqlitePrinter().print(node)).toThrow(UnsupportedDialectFeatureError)
  })

  it("SQLite EXPLAIN (FORMAT JSON) throws", () => {
    const node: ExplainNode = { type: "explain", statement: stmt, format: "JSON" }
    expect(() => new SqlitePrinter().print(node)).toThrow(UnsupportedDialectFeatureError)
  })

  it("SQLite bare EXPLAIN still works (opcodes)", () => {
    const node: ExplainNode = { type: "explain", statement: stmt }
    const r = new SqlitePrinter().print(node)
    expect(r.sql).toMatch(/^EXPLAIN /)
  })

  it("MySQL rewrites (FORMAT JSON) to FORMAT=JSON (no parens, equals)", () => {
    const node: ExplainNode = { type: "explain", statement: stmt, format: "JSON" }
    const r = new MysqlPrinter().print(node)
    expect(r.sql).toContain("FORMAT=JSON")
    expect(r.sql).not.toContain("(FORMAT JSON)")
  })

  it("MySQL rejects YAML / XML formats", () => {
    const yamlNode: ExplainNode = { type: "explain", statement: stmt, format: "YAML" }
    expect(() => new MysqlPrinter().print(yamlNode)).toThrow(UnsupportedDialectFeatureError)
    const xmlNode: ExplainNode = { type: "explain", statement: stmt, format: "XML" }
    expect(() => new MysqlPrinter().print(xmlNode)).toThrow(UnsupportedDialectFeatureError)
  })

  it("MySQL EXPLAIN ANALYZE only accepts FORMAT=TREE (not JSON/TRADITIONAL)", () => {
    const jsonNode: ExplainNode = {
      type: "explain",
      statement: stmt,
      analyze: true,
      format: "JSON",
    }
    expect(() => new MysqlPrinter().print(jsonNode)).toThrow(UnsupportedDialectFeatureError)

    const treeNode: ExplainNode = {
      type: "explain",
      statement: stmt,
      analyze: true,
      format: "TEXT",
    }
    // TEXT is not in the MySQL-accepted set; the `format !== "TREE"`
    // guard catches all non-TREE formats when ANALYZE is set.
    expect(() => new MysqlPrinter().print(treeNode)).toThrow(UnsupportedDialectFeatureError)
  })
})
