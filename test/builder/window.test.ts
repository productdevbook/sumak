import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { val } from "../../src/query/expression.ts"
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
