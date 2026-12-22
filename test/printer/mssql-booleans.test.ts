import { describe, expect, it } from "vitest"

import { col, eq, lit } from "../../src/ast/expression.ts"
import type { SelectNode } from "../../src/ast/nodes.ts"
import { createSelectNode, tableRef } from "../../src/ast/nodes.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { MssqlPrinter } from "../../src/printer/mssql.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { not, or } from "../../src/query/expression.ts"
import { case_, coalesce } from "../../src/query/functions.ts"
import { boolean, integer, serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      age: integer().notNull(),
      active: boolean().notNull(),
    },
  },
})

const mssql = sumak({ dialect: mssqlDialect(), schema })

describe("MSSQL: conditions and values are different things", () => {
  describe("a condition is needed", () => {
    it("an empty or() in WHERE is (1=0)", () => {
      const q = mssql
        .selectFrom("users")
        .select("id")
        .where(() => or())
        .toSQL()
      expect(q.sql).toBe("SELECT [id] FROM [users] WHERE (1=0)")
    })

    it("a boolean column in WHERE is compared to 1", () => {
      const q = mssql
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.active)
        .toSQL()
      expect(q.sql).toBe("SELECT [id] FROM [users] WHERE ([active] = 1)")
    })

    it("a boolean column under AND and NOT is compared to 1", () => {
      const q = mssql
        .selectFrom("users")
        .select("id")
        .where(({ users }) => not(users.active.and(users.age.gt(1))))
        .toSQL()
      expect(q.sql).toBe("SELECT [id] FROM [users] WHERE (NOT (([active] = 1) AND ([age] > @p0)))")
      expect(q.params).toEqual([1])
    })

    it("a boolean column in HAVING is compared to 1", () => {
      const q = mssql
        .selectFrom("users")
        .select("id")
        .groupBy("id")
        .having(({ users }) => users.active)
        .toSQL()
      expect(q.sql).toBe("SELECT [id] FROM [users] GROUP BY [id] HAVING ([active] = 1)")
    })

    it("a boolean column as a CASE WHEN condition is compared to 1", () => {
      const q = mssql
        .selectFrom("users")
        .select(({ users }) => ({ c: case_().when(users.active, "a").else_("b").end() }))
        .toSQL()
      expect(q.sql).toBe(
        "SELECT CASE WHEN ([active] = 1) THEN @p0 ELSE @p1 END AS [c] FROM [users]",
      )
    })
  })

  describe("a value is needed", () => {
    it("a comparison in the select list is CASE WHEN … THEN 1 ELSE 0 END", () => {
      const q = mssql
        .selectFrom("users")
        .select(({ users }) => ({ adult: users.age.gt(18) }))
        .toSQL()
      expect(q.sql).toBe("SELECT CASE WHEN ([age] > @p0) THEN 1 ELSE 0 END AS [adult] FROM [users]")
      expect(q.params).toEqual([18])
    })

    it("a comparison in SET is CASE WHEN … THEN 1 ELSE 0 END", () => {
      const q = mssql
        .update("users")
        .set(({ users }) => ({ active: users.age.gt(18) }))
        .where(({ users }) => users.id.eq(1))
        .toSQL()
      expect(q.sql).toBe(
        "UPDATE [users] SET [active] = CASE WHEN ([age] > @p0) THEN 1 ELSE 0 END WHERE ([id] = @p1)",
      )
    })

    it("a comparison as a function argument is CASE WHEN … THEN 1 ELSE 0 END", () => {
      const q = mssql
        .selectFrom("users")
        .select(({ users }) => ({ v: coalesce(users.age.gt(18), users.active) }))
        .toSQL()
      expect(q.sql).toBe(
        "SELECT COALESCE(CASE WHEN ([age] > @p0) THEN 1 ELSE 0 END, [active]) AS [v] FROM [users]",
      )
    })

    it("a comparison in ORDER BY is CASE WHEN … THEN 1 ELSE 0 END", () => {
      const q = mssql
        .selectFrom("users")
        .select("id")
        .orderBy(({ users }) => users.age.gt(18))
        .toSQL()
      expect(q.sql).toBe(
        "SELECT [id] FROM [users] ORDER BY CASE WHEN ([age] > @p0) THEN 1 ELSE 0 END ASC",
      )
    })

    it("a boolean parameter stays a parameter", () => {
      const q = mssql
        .update("users")
        .set({ active: true })
        .where(({ users }) => users.id.eq(1))
        .toSQL()
      expect(q.sql).toBe("UPDATE [users] SET [active] = @p0 WHERE ([id] = @p1)")
    })
  })

  describe("the other dialects are unchanged", () => {
    const others = {
      pg: sumak({ dialect: pgDialect(), schema }),
      mysql: sumak({ dialect: mysqlDialect(), schema }),
      sqlite: sumak({ dialect: sqliteDialect(), schema }),
    }
    const quote = { pg: '"', mysql: "`", sqlite: '"' } as const
    const mark = { pg: "$1", mysql: "?", sqlite: "?" } as const

    for (const name of ["pg", "mysql", "sqlite"] as const) {
      const db = others[name] as unknown as typeof mssql
      const q = quote[name]

      it(`${name}: empty or(), a boolean column and a comparison print as before`, () => {
        expect(
          db
            .selectFrom("users")
            .select("id")
            .where(() => or())
            .toSQL().sql,
        ).toBe(`SELECT ${q}id${q} FROM ${q}users${q} WHERE FALSE`)
        expect(
          db
            .selectFrom("users")
            .select("id")
            .where(({ users }) => users.active)
            .toSQL().sql,
        ).toBe(`SELECT ${q}id${q} FROM ${q}users${q} WHERE ${q}active${q}`)
        expect(
          db
            .selectFrom("users")
            .select(({ users }) => ({ adult: users.age.gt(18) }))
            .toSQL().sql,
        ).toBe(`SELECT (${q}age${q} > ${mark[name]}) AS ${q}adult${q} FROM ${q}users${q}`)
      })
    }
  })
})

describe("MSSQL boolean literal emits 1/0", () => {
  it("literal true in WHERE emits 1", () => {
    const r = new MssqlPrinter().print({
      type: "select",
      columns: [{ type: "star" }],
      from: { type: "table_ref", name: "t" },
      joins: [],
      ctes: [],
      groupBy: [],
      orderBy: [],
      distinct: false,
      where: {
        type: "binary_op",
        op: "=",
        left: { type: "column_ref", column: "active" },
        right: { type: "literal", value: true },
      },
    })
    expect(r.sql).toContain("= 1")
    expect(r.sql).not.toContain("TRUE")
  })

  it("literal false as a condition emits (1=0)", () => {
    const r = new MssqlPrinter().print({
      type: "select",
      columns: [{ type: "star" }],
      from: { type: "table_ref", name: "t" },
      joins: [],
      ctes: [],
      groupBy: [],
      orderBy: [],
      distinct: false,
      where: { type: "literal", value: false },
    })
    expect(r.sql).toContain("WHERE (1=0)")
  })

  it("PG still emits TRUE/FALSE (other dialects unchanged)", () => {
    const q: SelectNode = {
      ...createSelectNode(),
      columns: [{ type: "star" }],
      from: tableRef("t"),
      where: eq(col("active"), lit(true)),
    }
    const r = new PgPrinter().print(q)
    expect(r.sql).toContain("TRUE")
  })

  it("DDL DEFAULT true emits `1` on MSSQL (and `TRUE` on PG)", async () => {
    const { DDLPrinter } = await import("../../src/printer/ddl.ts")
    const mssqlDdl = new DDLPrinter("mssql")
    const pgDdl = new DDLPrinter("pg")
    const node = {
      type: "create_table" as const,
      table: { type: "table_ref" as const, name: "t" },
      columns: [
        {
          type: "column_definition" as const,
          name: "active",
          dataType: "boolean",
          defaultTo: { type: "literal" as const, value: true },
        },
      ],
      constraints: [],
    }
    expect(mssqlDdl.print(node).sql).toContain("DEFAULT 1")
    expect(mssqlDdl.print(node).sql).not.toContain("TRUE")
    expect(pgDdl.print(node).sql).toContain("DEFAULT TRUE")
  })
})
