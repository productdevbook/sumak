import { describe, expect, it } from "vitest"

import type { SelectNode, FunctionCallNode } from "../../src/ast/nodes.ts"
import { createSelectNode, tableRef } from "../../src/ast/nodes.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { MysqlPrinter } from "../../src/printer/mysql.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { val, column } from "../../src/query/expression.ts"
import {
  count,
  denseRank,
  lag,
  lead,
  ntile,
  rank,
  rowNumber,
  sum,
} from "../../src/query/functions.ts"
import { boolean, integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      employees: {
        id: serial().primaryKey(),
        name: text().notNull(),
        dept: text().notNull(),
        salary: integer().notNull(),
        active: boolean().defaultTo(true),
      },
    },
  }),
})

describe("Window Functions", () => {
  it("ROW_NUMBER() OVER (ORDER BY id)", () => {
    const q = db
      .selectFrom("employees")
      .select("name")
      .select(({ employees }) => ({
        rn: rowNumber().over({ orderBy: [employees.id.asc()] }),
      }))
      .toSQL()
    expect(q.sql).toContain("ROW_NUMBER() OVER (ORDER BY")
    expect(q.sql).toContain('"rn"')
  })

  it("ROW_NUMBER() OVER (PARTITION BY dept ORDER BY salary DESC)", () => {
    const q = db
      .selectFrom("employees")
      .select(({ employees }) => ({
        rn: rowNumber().over({
          partitionBy: [employees.dept],
          orderBy: [employees.salary.desc()],
        }),
      }))
      .toSQL()
    expect(q.sql).toContain("ROW_NUMBER() OVER (PARTITION BY")
    expect(q.sql).toContain("ORDER BY")
    expect(q.sql).toContain("DESC")
  })

  it("RANK()", () => {
    const q = db
      .selectFrom("employees")
      .select(({ employees }) => ({
        rnk: rank().over({ orderBy: [employees.salary.desc()] }),
      }))
      .toSQL()
    expect(q.sql).toContain("RANK() OVER")
  })

  it("DENSE_RANK()", () => {
    const q = db
      .selectFrom("employees")
      .select(({ employees }) => ({
        drnk: denseRank().over({ orderBy: [employees.salary.desc()] }),
      }))
      .toSQL()
    expect(q.sql).toContain("DENSE_RANK() OVER")
  })

  it("SUM() OVER with frame", () => {
    const q = db
      .selectFrom("employees")
      .select(({ employees }) => ({
        running_total: sum(val(1)).over({
          partitionBy: [employees.dept],
          orderBy: [employees.salary.asc()],
          frame: {
            kind: "ROWS",
            start: { type: "unbounded_preceding" },
            end: { type: "current_row" },
          },
        }),
      }))
      .toSQL()
    expect(q.sql).toContain("SUM(")
    expect(q.sql).toContain("ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW")
  })

  it("COUNT() OVER with range frame", () => {
    const q = db
      .selectFrom("employees")
      .select(({ employees }) => ({
        cnt: count().over({
          orderBy: [employees.salary.asc()],
          frame: {
            kind: "RANGE",
            start: { type: "preceding", value: 100 },
            end: { type: "following", value: 100 },
          },
        }),
      }))
      .toSQL()
    expect(q.sql).toContain("RANGE BETWEEN 100 PRECEDING AND 100 FOLLOWING")
  })

  it("NTILE(4)", () => {
    const q = db
      .selectFrom("employees")
      .select(({ employees }) => ({
        quartile: ntile(4).over({ orderBy: [employees.salary.desc()] }),
      }))
      .toSQL()
    expect(q.sql).toContain("NTILE(4)")
    expect(q.sql).toContain("OVER")
  })

  it("LAG()", () => {
    const q = db
      .selectFrom("employees")
      .select(({ employees }) => ({
        prev_salary: lag(val(0), 1).over({ orderBy: [employees.salary.asc()] }),
      }))
      .toSQL()
    expect(q.sql).toContain("LAG(")
    expect(q.sql).toContain("OVER")
  })

  it("LEAD()", () => {
    const q = db
      .selectFrom("employees")
      .select(({ employees }) => ({
        next_salary: lead(val(0), 1).over({ orderBy: [employees.salary.asc()] }),
      }))
      .toSQL()
    expect(q.sql).toContain("LEAD(")
    expect(q.sql).toContain("OVER")
  })

  it("empty OVER ()", () => {
    const q = db
      .selectFrom("employees")
      .select({
        total: count().over({}),
      })
      .toSQL()
    expect(q.sql).toContain("COUNT(*) OVER ()")
  })
})

describe("COUNT(DISTINCT)", () => {
  const tables = {
    employees: {
      id: serial().primaryKey(),
      dept: text().notNull(),
    },
  }

  it("COUNT(DISTINCT col) in PG", () => {
    const q = db
      .selectFrom("employees")
      .select({ unique_count: count(val("test"), { distinct: true }) })
      .toSQL()
    expect(q.sql).toContain("COUNT(DISTINCT")
  })

  it("COUNT(DISTINCT col) in MySQL", () => {
    const mydb = sumak({ dialect: mysqlDialect(), schema: defineSchema({ tables }) })
    const q = mydb
      .selectFrom("employees")
      .select({ unique_count: count(val("test"), { distinct: true }) })
      .toSQL()
    expect(q.sql).toContain("COUNT(DISTINCT")
  })

  it("COUNT(DISTINCT col) in MSSQL", () => {
    const msdb = sumak({ dialect: mssqlDialect(), schema: defineSchema({ tables }) })
    const q = msdb
      .selectFrom("employees")
      .select({ unique_count: count(val("test"), { distinct: true }) })
      .toSQL()
    expect(q.sql).toContain("COUNT(DISTINCT")
  })

  it("COUNT(DISTINCT col) in SQLite", () => {
    const sldb = sumak({ dialect: sqliteDialect(), schema: defineSchema({ tables }) })
    const q = sldb
      .selectFrom("employees")
      .select({ unique_count: count(val("test"), { distinct: true }) })
      .toSQL()
    expect(q.sql).toContain("COUNT(DISTINCT")
  })
})

describe("MySQL GROUPS window frame rejection", () => {
  it("mysql throws UnsupportedDialectFeatureError on GROUPS frame", () => {
    const printer = new MysqlPrinter()
    const expr = rowNumber().over({
      orderBy: [column("id")],
      frame: { kind: "GROUPS", start: { type: "unbounded_preceding" } },
    })
    const node: SelectNode = {
      ...createSelectNode(),
      from: tableRef("t"),
      columns: [expr.node],
    }
    expect(() => printer.print(node)).toThrow(UnsupportedDialectFeatureError)
  })

  it("pg allows GROUPS frame (PG 11+ supports it)", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({ tables: { t: { id: serial().primaryKey() } } }),
    })
    const r = db
      .selectFrom("t")
      .select({
        rn: rowNumber().over({
          orderBy: [column("id")],
          frame: { kind: "GROUPS", start: { type: "unbounded_preceding" } },
        }),
      })
      .toSQL()
    expect(r.sql).toContain("GROUPS UNBOUNDED PRECEDING")
  })
})

describe("Window-only functions throw when emitted without OVER", () => {
  const db = sumak({
    dialect: pgDialect(),
    schema: defineSchema({ tables: { users: { id: serial().primaryKey() } } }),
  })

  it("bare `rowNumber()` in SELECT throws at print time", () => {
    expect(() => db.selectFrom("users").select({ rn: rowNumber() }).toSQL()).toThrow(
      /window function/,
    )
  })

  it("`rowNumber().over({ orderBy })` is allowed", () => {
    const r = db
      .selectFrom("users")
      .select({ rn: rowNumber().over({ orderBy: [column("id")] }) })
      .toSQL()
    expect(r.sql).toContain("ROW_NUMBER() OVER")
  })

  it("raw AST with window-only name also throws at print time", () => {
    const printer = new PgPrinter()
    const fn: FunctionCallNode = { type: "function_call", name: "LAG", args: [] }
    const node: SelectNode = {
      ...createSelectNode(),
      from: tableRef("t"),
      columns: [fn],
    }
    expect(() => printer.print(node)).toThrow(/window function/)
  })
})
