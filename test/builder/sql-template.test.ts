import { describe, expect, it } from "vitest"

import type { ExpressionNode, RawNode } from "../../src/ast/nodes.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { val } from "../../src/query/expression.ts"
import { sql } from "../../src/query/sql.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
    },
  },
})

const db = sumak({ dialect: pgDialect(), schema })

function rawNode(expr: { node: ExpressionNode }): RawNode {
  return expr.node as RawNode
}

describe("sql tagged template literal", () => {
  it("plain SQL without interpolation", () => {
    const expr = sql`SELECT 1`
    const node = rawNode(expr)
    expect(node.type).toBe("raw")
    expect(node.sql).toBe("SELECT 1")
    expect(node.params).toEqual([])
  })

  it("parameterizes primitive values", () => {
    const expr = sql`SELECT * FROM users WHERE name = ${"Alice"}`
    const node = rawNode(expr)
    expect(node.params).toEqual(["Alice"])
    // Sentinel uses a null-byte delimiter that users can't type in a string.
    expect(node.sql).toContain("\x00SUMAK_PARAM_0\x00")
  })

  it("parameterizes numbers", () => {
    const expr = sql`SELECT * FROM users WHERE id = ${42}`
    const node = rawNode(expr)
    expect(node.params).toEqual([42])
  })

  it("handles multiple interpolations", () => {
    const expr = sql`SELECT * FROM users WHERE name = ${"Alice"} AND id = ${1}`
    const node = rawNode(expr)
    expect(node.params).toEqual(["Alice", 1])
    expect(node.sql).toContain("\x00SUMAK_PARAM_0\x00")
    expect(node.sql).toContain("\x00SUMAK_PARAM_1\x00")
  })

  it("sql.unsafe for unsafe SQL", () => {
    const expr = sql`SELECT * FROM ${sql.unsafe("users")} WHERE 1=1`
    const node = rawNode(expr)
    expect(node.sql).toContain("users")
  })

  it("can be used in selectExpr", () => {
    const q = db
      .selectFrom("users")
      .select({ today: sql`CURRENT_DATE` })
      .toSQL()
    expect(q.sql).toContain("CURRENT_DATE")
    expect(q.sql).toContain('"today"')
  })

  it("keeps the plain-text SQL of unsafe and literal pieces", () => {
    const node = rawNode(sql`SELECT * FROM ${sql.unsafe("users")} WHERE 1=1`)
    expect(node.sql).toContain("users")
  })
})

const dialects = {
  pg: pgDialect(),
  mysql: mysqlDialect(),
  sqlite: sqliteDialect(),
  mssql: mssqlDialect(),
}

const render = (dialect: keyof typeof dialects, build: () => ReturnType<typeof sql>) => {
  const d = sumak({ dialect: dialects[dialect], schema })
  const q = d.selectFrom("users").select({ v: build() }).toSQL()
  return { sql: q.sql.replace(/^SELECT /, "").replace(/ AS \S+ FROM .*$/, ""), params: q.params }
}

type Row = Record<keyof typeof dialects, string>

describe("sql template pieces print per dialect", () => {
  const cases: [string, () => ReturnType<typeof sql>, Row][] = [
    [
      "sql.ref",
      () => sql`${sql.ref("id")}`,
      { pg: '"id"', sqlite: '"id"', mysql: "`id`", mssql: "[id]" },
    ],
    [
      "sql.ref with table",
      () => sql`${sql.ref("id", "users")}`,
      { pg: '"users"."id"', sqlite: '"users"."id"', mysql: "`users`.`id`", mssql: "[users].[id]" },
    ],
    [
      "sql.table",
      () => sql`FROM ${sql.table("users")}`,
      { pg: 'FROM "users"', sqlite: 'FROM "users"', mysql: "FROM `users`", mssql: "FROM [users]" },
    ],
    [
      "sql.table with schema",
      () => sql`FROM ${sql.table("users", "public")}`,
      {
        pg: 'FROM "public"."users"',
        sqlite: 'FROM "public"."users"',
        mysql: "FROM `public`.`users`",
        mssql: "FROM [public].[users]",
      },
    ],
    [
      "sql.lit number",
      () => sql`LIMIT ${sql.lit(10)}`,
      { pg: "LIMIT 10", sqlite: "LIMIT 10", mysql: "LIMIT 10", mssql: "LIMIT 10" },
    ],
    [
      "sql.lit boolean, string and null",
      () => sql`${sql.lit(true)} ${sql.lit("it's")} ${sql.lit(null)}`,
      {
        pg: "TRUE 'it''s' NULL",
        sqlite: "TRUE 'it''s' NULL",
        mysql: "TRUE 'it''s' NULL",
        mssql: "1 N'it''s' NULL",
      },
    ],
    [
      "embedded quote characters in sql.ref",
      () => sql`${sql.ref('a"b`c]d')}`,
      {
        pg: '"a""b`c]d"',
        sqlite: '"a""b`c]d"',
        mysql: '`a"b``c]d`',
        mssql: '[a"b`c]]d]',
      },
    ],
    [
      "embedded quote characters in sql.table with schema",
      () => sql`${sql.table('a"b`c]d', 'sch"e]ma')}`,
      {
        pg: '"sch""e]ma"."a""b`c]d"',
        sqlite: '"sch""e]ma"."a""b`c]d"',
        mysql: '`sch"e]ma`.`a"b``c]d`',
        mssql: '[sch"e]]ma].[a"b`c]]d]',
      },
    ],
  ]

  for (const [name, build, expected] of cases) {
    it.each(Object.keys(dialects) as (keyof typeof dialects)[])(`${name}: %s`, (dialect) => {
      const out = render(dialect, build)
      expect(out.sql).toBe(expected[dialect])
      expect(out.params).toEqual([])
    })
  }

  it.each([
    ["pg", "$1 $2 $3"],
    ["mysql", "? ? ?"],
    ["sqlite", "? ? ?"],
    ["mssql", "@p0 @p1 @p2"],
  ] as const)("val() expressions bind their values: %s", (dialect, expected) => {
    const out = render(dialect, () => sql`${val("it's")} ${val(true)} ${val(42)}`)
    expect(out.sql).toBe(expected)
    expect(out.params).toEqual(["it's", dialect === "sqlite" ? 1 : true, 42])
  })

  it.each([
    ["pg", "$1 x = $2 AND y = $3 $4"],
    ["mysql", "? x = ? AND y = ? ?"],
    ["sqlite", "? x = ? AND y = ? ?"],
    ["mssql", "@p0 x = @p1 AND y = @p2 @p3"],
  ] as const)("nested templates renumber parameters: %s", (dialect, expected) => {
    const out = render(dialect, () => sql`${"a"} ${sql`x = ${"b"} AND y = ${1}`} ${"c"}`)
    expect(out.sql).toBe(expected)
    expect(out.params).toEqual(["a", "b", 1, "c"])
  })
})
