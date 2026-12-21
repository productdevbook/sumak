import { describe, expect, it } from "vitest"

import { col, eq } from "../src/ast/expression.ts"
import type { ExplainNode, SelectNode } from "../src/ast/nodes.ts"
import { createSelectNode } from "../src/ast/nodes.ts"
import { UnsupportedDialectFeatureError } from "../src/errors.ts"
import { MssqlPrinter } from "../src/printer/mssql.ts"
import { MysqlPrinter } from "../src/printer/mysql.ts"
import { SqlitePrinter } from "../src/printer/sqlite.ts"
import { deleteNode, selectNode } from "./helpers/nodes.ts"

describe("Audit #21 regressions", () => {
  describe("MSSQL DELETE with JOIN uses correct multi-table syntax", () => {
    it("emits `DELETE <target> FROM <target> <joins>`", () => {
      const node = {
        ...deleteNode("users"),
        joins: [
          {
            type: "join" as const,
            joinType: "INNER" as const,
            table: { type: "table_ref" as const, name: "orders" },
            on: eq(col("id", "users"), col("user_id", "orders")),
          },
        ],
      }
      const r = new MssqlPrinter().print(node)
      expect(r.sql).toMatch(/^DELETE \[users\] FROM \[users\] INNER JOIN/)
      expect(r.sql).not.toContain("DELETE FROM [users] INNER JOIN")
    })

    it("aliased target: DELETE [o] FROM [orders] AS [o]", () => {
      const node = {
        ...deleteNode("orders"),
        table: { type: "table_ref" as const, name: "orders", alias: "o" },
        joins: [
          {
            type: "join" as const,
            joinType: "INNER" as const,
            table: { type: "table_ref" as const, name: "users" },
            on: eq(col("id", "users"), col("user_id", "o")),
          },
        ],
      }
      const r = new MssqlPrinter().print(node)
      expect(r.sql).toMatch(/^DELETE \[o\] FROM \[orders\] AS \[o\] INNER JOIN/)
    })

    it("prints `USING` as a CROSS JOIN on MSSQL", () => {
      const node = { ...deleteNode("orders"), using: { type: "table_ref" as const, name: "users" } }
      expect(new MssqlPrinter().print(node).sql).toBe(
        "DELETE [orders] FROM [orders] CROSS JOIN [users]",
      )
    })
  })

  describe("MySQL rejects PG-only lock modes", () => {
    it("forNoKeyUpdate throws", () => {
      const node = { ...selectNode("users"), lock: { mode: "NO KEY UPDATE" as const } }
      expect(() => new MysqlPrinter().print(node)).toThrow(UnsupportedDialectFeatureError)
    })

    it("forKeyShare throws", () => {
      const node = { ...selectNode("users"), lock: { mode: "KEY SHARE" as const } }
      expect(() => new MysqlPrinter().print(node)).toThrow(UnsupportedDialectFeatureError)
    })

    it("forUpdate still works", () => {
      const node = { ...selectNode("users"), lock: { mode: "UPDATE" as const } }
      const r = new MysqlPrinter().print(node)
      expect(r.sql).toContain("FOR UPDATE")
    })

    it("forShare still works", () => {
      const node = { ...selectNode("users"), lock: { mode: "SHARE" as const } }
      const r = new MysqlPrinter().print(node)
      expect(r.sql).toContain("FOR SHARE")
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
})
