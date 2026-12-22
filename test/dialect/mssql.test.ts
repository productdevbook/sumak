import { describe, expect, it } from "vitest"

import { col } from "../../src/ast/expression.ts"
import type { SelectNode } from "../../src/ast/nodes.ts"
import { createSelectNode, tableRef } from "../../src/ast/nodes.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { MssqlPrinter } from "../../src/printer/mssql.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { selectNode } from "../helpers/nodes.ts"

describe("mssqlDialect", () => {
  it("creates a dialect with name mssql", () => {
    const dialect = mssqlDialect()
    expect(dialect.name).toBe("mssql")
  })

  it("creates a MssqlPrinter", () => {
    const dialect = mssqlDialect()
    const printer = dialect.createPrinter()
    const result = printer.print(selectNode("users", "id"))
    expect(result.sql).toContain("[id]")
    expect(result.sql).toContain("[users]")
  })
})

describe("MSSQL guards", () => {
  it("OFFSET without ORDER BY throws a helpful error", () => {
    const db = sumak({
      dialect: mssqlDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey() } } }),
    })
    const q = db.selectFrom("users").select("id")
    expect(() => q.offset(10).toSQL()).toThrow(/requires ORDER BY/)
  })

  it("OFFSET + ORDER BY works", () => {
    const db = sumak({
      dialect: mssqlDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey() } } }),
    })
    const r = db.selectFrom("users").select("id").orderBy("id").offset(10).toSQL()
    expect(r.sql).toContain("ORDER BY")
    expect(r.sql).toContain("OFFSET")
  })

  it("NULLS LAST becomes a CASE key on MSSQL", () => {
    const printer = new MssqlPrinter()
    const node: SelectNode = {
      ...createSelectNode(),
      from: tableRef("t"),
      columns: [{ type: "star" }],
      orderBy: [{ expr: col("name"), direction: "ASC", nulls: "LAST" }],
    }
    expect(printer.print(node).sql).toBe(
      "SELECT * FROM [t] ORDER BY CASE WHEN [name] IS NULL THEN 1 ELSE 0 END, [name] ASC",
    )
  })
})

describe("MSSQL .offset() needs ORDER BY, also with 0", () => {
  it(".offset(0) prints the statement every other page prints", () => {
    const db = sumak({
      dialect: mssqlDialect(),
      schema: defineSchema({ tables: { t: { id: serial().primaryKey(), name: text() } } }),
    })
    const page = (n: number) => db.selectFrom("t").select("id").orderBy("id").offset(n).toSQL()
    expect(page(0)).toEqual({
      sql: "SELECT [id] FROM [t] ORDER BY [id] ASC OFFSET @p0 ROWS",
      params: [0],
    })
    expect(page(40).sql).toBe(page(0).sql)
    expect(() => db.selectFrom("t").select("id").offset(0).toSQL()).toThrow(
      "OFFSET/FETCH requires ORDER BY",
    )
  })

  it(".offset(5) without orderBy still throws", () => {
    const db = sumak({
      dialect: mssqlDialect(),
      schema: defineSchema({ tables: { t: { id: serial().primaryKey(), name: text() } } }),
    })
    expect(() => db.selectFrom("t").select("id").offset(5).toSQL()).toThrow(
      UnsupportedDialectFeatureError,
    )
  })
})
