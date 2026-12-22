import { describe, expect, it } from "vitest"

import { col } from "../../src/ast/expression.ts"
import type { JsonAccessNode, SelectNode } from "../../src/ast/nodes.ts"
import { createSelectNode } from "../../src/ast/nodes.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { MssqlPrinter } from "../../src/printer/mssql.ts"
import { MysqlPrinter } from "../../src/printer/mysql.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { SqlitePrinter } from "../../src/printer/sqlite.ts"
import { Expression } from "../../src/query/expression.ts"
import { jsonb, serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({ tables: { docs: { id: serial().primaryKey(), data: jsonb() } } })

describe("JSON path operators", () => {
  const pg = sumak({ dialect: pgDialect(), schema })

  it("atPath is #> with a path array", () => {
    const q = pg
      .selectFrom("docs")
      .select(({ docs }) => ({ v: docs.data.atPath("a.b") }))
      .toSQL()
    expect(q.sql).toBe('SELECT "data"#>\'{a,b}\' AS "v" FROM "docs"')
    expect(q.params).toEqual([])
  })

  it("textPath is #>> and reads as text", () => {
    const q = pg
      .selectFrom("docs")
      .select(({ docs }) => ({ v: docs.data.textPath("a.b") }))
      .toSQL()
    expect(q.sql).toBe('SELECT "data"#>>\'{a,b}\' AS "v" FROM "docs"')
  })

  it("chains after a key step", () => {
    const q = pg
      .selectFrom("docs")
      .select(({ docs }) => ({ v: docs.data.at("a").textPath("b.c") }))
      .toSQL()
    expect(q.sql).toContain("->'a'#>>'{b,c}'")
  })

  it("a numeric key is an array index, a string key an object key", () => {
    const index = pg
      .selectFrom("docs")
      .select(({ docs }) => ({ v: docs.data.at("0") }))
      .toSQL()
    expect(index.sql).toBe('SELECT "data"->0 AS "v" FROM "docs"')
    const key = pg
      .selectFrom("docs")
      .select(({ docs }) => ({ v: docs.data.at("name") }))
      .toSQL()
    expect(key.sql).toBe('SELECT "data"->\'name\' AS "v" FROM "docs"')
  })

  it("chains key steps and reads text with ->>", () => {
    const nested = pg
      .selectFrom("docs")
      .select(({ docs }) => ({ v: docs.data.at("address").at("city") }))
      .toSQL()
    expect(nested.sql).toBe('SELECT "data"->\'address\'->\'city\' AS "v" FROM "docs"')
    const text = pg
      .selectFrom("docs")
      .select(({ docs }) => ({ v: docs.data.text("name") }))
      .toSQL()
    expect(text.sql).toBe('SELECT "data"->>\'name\' AS "v" FROM "docs"')
  })

  it("MySQL refuses the path operators", () => {
    const my = sumak({ dialect: mysqlDialect(), schema })
    expect(() =>
      my
        .selectFrom("docs")
        .select(({ docs }) => ({ v: docs.data.atPath("a.b") }))
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})

describe("JSON atPath / textPath emits PG {a,b,c} array literal", () => {
  const jsonPath = (path: string, operator: "#>" | "#>>") =>
    new Expression<unknown>({ type: "json_access", expr: col("data"), path, operator })

  const db = sumak({
    dialect: pgDialect(),
    schema: defineSchema({ tables: { t: { id: serial().primaryKey(), data: jsonb() } } }),
  })

  it("#> path uses `'{a,b,c}'` form, not `'a.b.c'`", () => {
    const expr = jsonPath("address.city", "#>")
    const q = db.selectFrom("t").select({ v: expr }).toSQL()
    expect(q.sql).toContain("#>'{address,city}'")
    expect(q.sql).not.toContain("'address.city'")
  })

  it("#>> text-path uses `'{a,b,c}'` form", () => {
    const expr = jsonPath("a.b", "#>>")
    const q = db.selectFrom("t").select({ v: expr }).toSQL()
    expect(q.sql).toContain("#>>'{a,b}'")
  })

  it("rejects segments with injection-prone characters", () => {
    const expr = jsonPath("a,b", "#>")
    expect(() => db.selectFrom("t").select({ v: expr }).toSQL()).toThrow(
      /Invalid JSON path segment/,
    )
  })

  it("rejects empty segments (leading/trailing dot)", () => {
    const expr = jsonPath("a..b", "#>")
    expect(() => db.selectFrom("t").select({ v: expr }).toSQL()).toThrow(
      /Invalid JSON path segment/,
    )
  })

  it("rejects backslash and newline in path segments", () => {
    for (const bad of ["a\\b.c", "a.b\nc", "a.b\rc"]) {
      const expr = jsonPath(bad, "#>")
      expect(() => db.selectFrom("t").select({ v: expr }).toSQL()).toThrow(
        /Invalid JSON path segment/,
      )
    }
  })
})

const selectOf = (expr: SelectNode["columns"][0]): SelectNode => ({
  ...createSelectNode(),
  columns: [expr],
  from: { type: "table_ref", name: "t" },
})

describe("MSSQL has no JSON path operators (->, ->>, #>, #>>)", () => {
  it("JsonAccess is read with OPENJSON", () => {
    const node = selectOf({
      type: "json_access",
      expr: { type: "column_ref", column: "data" },
      operator: "->>",
      path: "name",
    } as JsonAccessNode)
    expect(new MssqlPrinter().print(node).sql).toBe(
      "SELECT (SELECT [value] FROM OPENJSON(CASE WHEN ISJSON([data]) = 1 THEN [data] END) WHERE [key] = N'name') FROM [t]",
    )
  })
})

describe("MySQL/SQLite reject #> and #>> (PG-only path operators)", () => {
  it("MySQL #>> throws", () => {
    const node = selectOf({
      type: "json_access",
      expr: { type: "column_ref", column: "data" },
      operator: "#>>",
      path: "a.b",
    } as JsonAccessNode)
    expect(() => new MysqlPrinter().print(node)).toThrow(UnsupportedDialectFeatureError)
  })

  it("SQLite #> throws", () => {
    const node = selectOf({
      type: "json_access",
      expr: { type: "column_ref", column: "data" },
      operator: "#>",
      path: "a.b",
    } as JsonAccessNode)
    expect(() => new SqlitePrinter().print(node)).toThrow(UnsupportedDialectFeatureError)
  })

  it("MySQL -> still works (dialect-supported)", () => {
    const node = selectOf({
      type: "json_access",
      expr: { type: "column_ref", column: "data" },
      operator: "->",
      path: "name",
    } as JsonAccessNode)
    const r = new MysqlPrinter().print(node)
    expect(r.sql).toContain("->")
  })

  it("PG #>> still works (dialect-native)", () => {
    const node = selectOf({
      type: "json_access",
      expr: { type: "column_ref", column: "data" },
      operator: "#>>",
      path: "a.b",
    } as JsonAccessNode)
    const r = new PgPrinter().print(node)
    expect(r.sql).toContain("#>>")
  })
})

const selectJsonAccess = (op: "->" | "->>", path: string): SelectNode => ({
  ...createSelectNode(),
  columns: [
    {
      type: "json_access",
      expr: { type: "column_ref", column: "data" },
      operator: op,
      path,
    } as JsonAccessNode,
  ],
  from: { type: "table_ref", name: "t" },
})

describe("MySQL / SQLite JSON `->` uses JSONPath ($.path / $[n])", () => {
  it("MySQL at('name') → `data`->'$.name'", () => {
    const r = new MysqlPrinter().print(selectJsonAccess("->", "name"))
    expect(r.sql).toContain(`->'$."name"'`)
    expect(r.sql).not.toMatch(/->'name'/)
  })

  it("MySQL at('0') → `data`->'$[0]' (array index)", () => {
    const r = new MysqlPrinter().print(selectJsonAccess("->", "0"))
    expect(r.sql).toContain("->'$[0]'")
    expect(r.sql).not.toContain("->'0'")
  })

  it("SQLite ->> name → \"data\"->>'$.name'", () => {
    const r = new SqlitePrinter().print(selectJsonAccess("->>", "name"))
    expect(r.sql).toContain(`->>'$."name"'`)
  })

  it("embedded single quote in path key is escape-doubled", () => {
    // e.g. `at("a'b")` should still land as a well-formed literal.
    const r = new MysqlPrinter().print(selectJsonAccess("->", "a'b"))
    expect(r.sql).toContain(`->'$."a''b"'`)
  })
})
