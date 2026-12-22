import { describe, expect, it } from "vitest"

import type { ExpressionNode, RawNode, SelectNode } from "../../src/ast/nodes.ts"
import { createSelectNode, tableRef } from "../../src/ast/nodes.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { MssqlPrinter } from "../../src/printer/mssql.ts"
import { MysqlPrinter } from "../../src/printer/mysql.ts"
import { SqlitePrinter } from "../../src/printer/sqlite.ts"
import { val } from "../../src/query/expression.ts"
import { case_ } from "../../src/query/functions.ts"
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

describe("sql`` template — __PARAM_N__ substitution", () => {
  const db = sumak({
    dialect: pgDialect(),
    schema: defineSchema({
      tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
    }),
  })

  it("single interpolation becomes a dialect placeholder, not a literal sentinel", () => {
    const q = db
      .selectFrom("users")
      .where(() => sql<boolean>`id = ${42}`)
      .select("id")
      .toSQL()
    expect(q.sql).toContain("id = $1")
    expect(q.sql).not.toContain("__PARAM")
    expect(q.params).toEqual([42])
  })

  it("multiple interpolations combine with surrounding params at the correct offsets", () => {
    const q = db
      .selectFrom("users")
      .where(({ users }) => users.name.eq("Alice"))
      .where(() => sql<boolean>`id > ${5} AND id < ${100}`)
      .select("id")
      .toSQL()
    // "Alice" is $1, then sql`` params slot in at $2 / $3
    expect(q.sql).toContain("id > $2 AND id < $3")
    expect(q.params).toEqual(["Alice", 5, 100])
  })

  it("MySQL uses `?` placeholders for interpolations", () => {
    const printer = new MysqlPrinter()
    const node: SelectNode = {
      ...createSelectNode(),
      from: tableRef("users"),
      columns: [{ type: "star" }],
      where: (sql<boolean>`id = ${7}` as any).node as ExpressionNode,
    }
    const r = printer.print(node)
    expect(r.sql).toContain("id = ?")
    expect(r.params).toEqual([7])
  })

  it("MSSQL uses `@pN` placeholders for interpolations", () => {
    const printer = new MssqlPrinter()
    const node: SelectNode = {
      ...createSelectNode(),
      from: tableRef("users"),
      columns: [{ type: "star" }],
      where: (sql<boolean>`id = ${7}` as any).node as ExpressionNode,
    }
    const r = printer.print(node)
    expect(r.sql).toContain("id = @p0")
    expect(r.params).toEqual([7])
  })

  it("SQLite uses `?` placeholders for interpolations", () => {
    const printer = new SqlitePrinter()
    const node: SelectNode = {
      ...createSelectNode(),
      from: tableRef("users"),
      columns: [{ type: "star" }],
      where: (sql<boolean>`id = ${7}` as any).node as ExpressionNode,
    }
    const r = printer.print(node)
    expect(r.sql).toContain("id = ?")
    expect(r.params).toEqual([7])
  })
})

describe("sql`` template — complex expressions", () => {
  it("prints the expression instead of emitting `(?)`", () => {
    const complexExpr = case_()
      .when(sql<boolean>`true`, 1)
      .else_(0)
      .end()
    const r = new SqlitePrinter().print(sql`SELECT ${complexExpr} FROM t`.node)
    expect(r.sql).toBe("SELECT CASE WHEN true THEN ? ELSE ? END FROM t")
    expect(r.params).toEqual([1, 0])
  })
})

describe("sql`` template sentinel collision", () => {
  const db = sumak({
    dialect: pgDialect(),
    schema: defineSchema({
      tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
    }),
  })

  it("user text containing the old __PARAM_0__ substring is NOT substituted", () => {
    // The new null-byte sentinel (\x00SUMAK_PARAM_N\x00) is unreachable
    // via normal string input, so user-supplied tokens can't be mistaken
    // for our placeholder.
    const q = db
      .selectFrom("users")
      .where(() => sql<boolean>`comment = ${"see __PARAM_0__"}`)
      .select("id")
      .toSQL()
    // The user's string is a param value; the literal `__PARAM_0__`
    // inside it stays inside the param, not embedded into the SQL.
    expect(q.params).toContain("see __PARAM_0__")
    // And the SQL string itself has no stray __PARAM token — just $1.
    expect(q.sql).toContain("= $1")
    expect(q.sql).not.toContain("__PARAM")
  })
})

describe("nested sql`` template sentinel renumbering", () => {
  it("inner sentinels do not collide with outer", () => {
    const inner = sql`inner=${"INNER_VAL"}`
    const outer = sql`SELECT ${"OUTER_VAL"}, (${inner}) FROM t`
    const node = (outer as any).node as { sql: string; params: unknown[] }
    expect(node.params).toEqual(["OUTER_VAL", "INNER_VAL"])
    // Each sentinel index should appear exactly once.
    expect(node.sql).toContain("SUMAK_PARAM_0")
    expect(node.sql).toContain("SUMAK_PARAM_1")
    // sanity: two distinct sentinels, not two _0
    expect(node.sql.match(/SUMAK_PARAM_0/g)).toHaveLength(1)
    expect(node.sql.match(/SUMAK_PARAM_1/g)).toHaveLength(1)
  })

  it("doubly nested templates keep params in order", () => {
    const a = sql`a=${"A"}`
    const b = sql`b=${"B"},${a}`
    const c = sql`${"C"},${b}`
    const node = (c as any).node as { params: unknown[]; sql: string }
    expect(node.params).toEqual(["C", "B", "A"])
    expect(node.sql.match(/SUMAK_PARAM_0/g)).toHaveLength(1)
    expect(node.sql.match(/SUMAK_PARAM_1/g)).toHaveLength(1)
    expect(node.sql.match(/SUMAK_PARAM_2/g)).toHaveLength(1)
  })
})
