import { describe, expect, expectTypeOf, it } from "vitest"

import { quantified } from "../../src/ast/function-nodes.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { column, val } from "../../src/query/expression.ts"
import * as mssqlFunctions from "../../src/query/functions-mssql.ts"
import * as sqliteFunctions from "../../src/query/functions-sqlite.ts"
import { allOf, anyOf, array } from "../../src/query/functions.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), role: text().notNull(), age: integer().notNull() },
    admins: { id: integer().primaryKey() },
  },
})

describe("anyOf / allOf + array — PG", () => {
  const db = sumak({ dialect: pgDialect(), schema })

  it("col = ANY(subquery) emits = ANY (SELECT ...)", () => {
    const { sql } = db
      .selectFrom("users")
      .where(({ users }) => users.id.eq(anyOf(db.selectFrom("admins").select("id"))))
      .selectAll()
      .toSQL()
    expect(sql).toMatch(/=\s*ANY\s*\(\s*SELECT/i)
  })

  it("col = ANY(ARRAY[...]) emits an array constructor", () => {
    const { sql, params } = db
      .selectFrom("users")
      .where(({ users }) => users.role.eq(anyOf(array(["admin", "editor"]))))
      .selectAll()
      .toSQL()
    expect(sql).toMatch(/=\s*ANY\s*\(\s*ARRAY\[/i)
    expect(params).toEqual(["admin", "editor"])
  })

  it("col > ALL(ARRAY[...]) renders ALL", () => {
    const { sql } = db
      .selectFrom("users")
      .where(({ users }) => users.age.gt(allOf(array([18, 21]))))
      .selectAll()
      .toSQL()
    expect(sql).toMatch(/>\s*ALL\s*\(\s*ARRAY\[/i)
  })

  it("SOME is printed as the quantifier token", () => {
    const base = db.selectFrom("users").selectAll().build()
    const node = {
      ...base,
      where: {
        type: "binary_op" as const,
        op: "=",
        left: { type: "column_ref" as const, column: "role" },
        right: quantified("SOME", array(["a"]).node),
      },
    }
    expect(new PgPrinter().print(node).sql).toMatch(/=\s*SOME\s*\(/i)
  })

  it("array([]) emits ARRAY[] — empty array literal", () => {
    const { sql } = db
      .selectFrom("users")
      .select({ tags: array<string>([]) })
      .toSQL()
    expect(sql).toMatch(/ARRAY\[\]/i)
  })
})

describe("MySQL — subquery form only", () => {
  const db = sumak({ dialect: mysqlDialect(), schema })

  it("ANY(subquery) allowed on MySQL", () => {
    const { sql } = db
      .selectFrom("users")
      .where(({ users }) => users.id.eq(anyOf(db.selectFrom("admins").select("id"))))
      .selectAll()
      .toSQL()
    expect(sql).toMatch(/=\s*ANY\s*\(\s*SELECT/i)
  })

  it("ANY(ARRAY[...]) rejected — array operand is PG-only", () => {
    expect(() =>
      db
        .selectFrom("users")
        .where(({ users }) => users.role.eq(anyOf(array(["a"]))))
        .selectAll()
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})

describe("SQLite — ANY/ALL rejected entirely", () => {
  const db = sumak({ dialect: sqliteDialect(), schema })

  it("anyOf(subquery) throws UnsupportedDialectFeatureError", () => {
    expect(() =>
      db
        .selectFrom("users")
        .where(({ users }) => users.id.eq(anyOf(db.selectFrom("admins").select("id"))))
        .selectAll()
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})

describe("MSSQL — ANY/ALL over a subquery", () => {
  const db = sumak({ dialect: mssqlDialect(), schema })

  it("allOf(subquery) prints > ALL (SELECT …)", () => {
    const { sql } = db
      .selectFrom("users")
      .where(({ users }) => users.age.gt(allOf(db.selectFrom("admins").select("id"))))
      .select("id")
      .toSQL()
    expect(sql).toBe("SELECT [id] FROM [users] WHERE ([age] > ALL (SELECT [id] FROM [admins]))")
  })

  it("anyOf(subquery) prints = ANY (SELECT …)", () => {
    const { sql } = db
      .selectFrom("users")
      .where(({ users }) => users.id.eq(anyOf(db.selectFrom("admins").select("id"))))
      .select("id")
      .toSQL()
    expect(sql).toBe("SELECT [id] FROM [users] WHERE ([id] = ANY (SELECT [id] FROM [admins]))")
  })

  it("an array operand still throws QUANTIFIED_ARRAY", () => {
    expect(() =>
      db
        .selectFrom("users")
        .where(({ users }) => users.role.eq(anyOf(array(["a"]))))
        .selectAll()
        .toSQL(),
    ).toThrow(/ANY\/ALL array operand is not supported in mssql/)
  })

  it("is exported by the sumak/mssql entry and not by the sqlite one", () => {
    expectTypeOf(mssqlFunctions.anyOf).toBeFunction()
    expectTypeOf(mssqlFunctions.allOf).toBeFunction()
    // @ts-expect-error SQLite has no ANY/ALL
    void sqliteFunctions.anyOf
  })
})

describe("quantified operand validation", () => {
  it("accepts subquery / array / param / literal operands", () => {
    expect(() => anyOf(val(1) as never)).not.toThrow()
    expect(() => anyOf(array([1]))).not.toThrow()
  })

  it("rejects operands that aren't any of the allowed forms (e.g. a column ref)", () => {
    expect(() => anyOf(column("x") as never)).toThrow(/subquery, array literal, or array param/)
  })
})
