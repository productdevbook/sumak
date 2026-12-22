import { describe, expect, it } from "vitest"

import { DDLPrinter } from "../../src/printer/ddl.ts"

describe("DDL printExpr handles binary_op, unary, between, in, is_null", () => {
  it("CHECK with binary_op does NOT emit `(?)`", () => {
    const node = {
      type: "create_table" as const,
      table: { type: "table_ref" as const, name: "accounts" },
      columns: [
        {
          type: "column_definition" as const,
          name: "age",
          dataType: "INT",
          check: {
            type: "binary_op" as const,
            op: ">",
            left: { type: "column_ref" as const, column: "age" },
            right: { type: "literal" as const, value: 0 },
          },
        },
      ],
      constraints: [],
    }
    const r = new DDLPrinter("pg").print(node)
    expect(r.sql).toContain('CHECK (("age" > 0))')
    expect(r.sql).not.toContain("(?)")
  })

  it("CHECK with is_null works", () => {
    const node = {
      type: "create_table" as const,
      table: { type: "table_ref" as const, name: "t" },
      columns: [
        {
          type: "column_definition" as const,
          name: "email",
          dataType: "TEXT",
          check: {
            type: "is_null" as const,
            expr: { type: "column_ref" as const, column: "email" },
            negated: true,
          },
        },
      ],
      constraints: [],
    }
    const r = new DDLPrinter("pg").print(node)
    expect(r.sql).toContain("CHECK")
    expect(r.sql).toContain("IS NOT NULL")
  })

  it("unsupported expression type throws a helpful error", () => {
    const node = {
      type: "create_table" as const,
      table: { type: "table_ref" as const, name: "t" },
      columns: [
        {
          type: "column_definition" as const,
          name: "x",
          dataType: "INT",
          check: {
            type: "case" as const,
            whens: [],
            else_: undefined,
          },
        },
      ],
      constraints: [],
    }
    expect(() => new DDLPrinter("pg").print(node)).toThrow(/DDLPrinter does not support/)
  })
})

describe("DDL printExpr validates function_call name", () => {
  it("rejects function name with parens / semicolons", () => {
    const node = {
      type: "create_table" as const,
      table: { type: "table_ref" as const, name: "t" },
      columns: [
        {
          type: "column_definition" as const,
          name: "x",
          dataType: "INT",
          defaultTo: {
            type: "function_call" as const,
            name: "foo(); DROP TABLE users; --",
            args: [],
          },
        },
      ],
      constraints: [],
    }
    expect(() => new DDLPrinter("pg").print(node)).toThrow(/Unsafe SQL function name/)
  })

  it("accepts legitimate function names (NOW, upper, etc.)", () => {
    const node = {
      type: "create_table" as const,
      table: { type: "table_ref" as const, name: "t" },
      columns: [
        {
          type: "column_definition" as const,
          name: "x",
          dataType: "INT",
          defaultTo: {
            type: "function_call" as const,
            name: "COALESCE",
            args: [{ type: "literal" as const, value: 0 }],
          },
        },
      ],
      constraints: [],
    }
    const r = new DDLPrinter("pg").print(node)
    expect(r.sql).toContain("DEFAULT COALESCE(0)")
  })
})
