import { describe, expect, it } from "vitest"

import { cast, col, fn, lit, param, raw, star, eq } from "../../src/ast/expression.ts"
import { createSelectNode, tableRef } from "../../src/ast/nodes.ts"
import type {
  SelectNode,
  FunctionCallNode,
  JoinNode,
  MergeNode,
  SubqueryNode,
} from "../../src/ast/nodes.ts"
import { BasePrinter } from "../../src/printer/base.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { createMergeNode, createInsertNode } from "../helpers/nodes.ts"

describe("BasePrinter", () => {
  const printer = new BasePrinter("pg")
  const own = (): BasePrinter => new BasePrinter("pg")

  function withColumns(
    ...columns: Parameters<typeof col>[] extends never[] ? any[] : any[]
  ): SelectNode {
    return { ...createSelectNode(), columns }
  }

  it("gives every print parameters of its own", () => {
    const one = own()
    const first = one.print(withColumns(param(0, 1)))
    const second = one.print(withColumns(param(0, 2), param(0, 3)))
    expect(first).toEqual({ sql: "SELECT $1", params: [1] })
    expect(second).toEqual({ sql: "SELECT $1, $2", params: [2, 3] })
  })

  it("keeps the line breaks of raw SQL in the pretty layout", () => {
    const node: SelectNode = {
      ...withColumns(raw("\n  1")),
      distinct: true,
      from: { type: "table_ref", name: "users" },
      where: raw("\n  a = 1"),
    }
    expect(own().print(node, { pretty: true }).sql).toBe(
      'SELECT DISTINCT\n  1\nFROM "users"\nWHERE\n  a = 1',
    )
    expect(own().print(node).sql).toBe('SELECT DISTINCT \n  1 FROM "users" WHERE \n  a = 1')
  })

  it("prints NULL literal", () => {
    const node = withColumns(lit(null))
    expect(printer.print(node).sql).toBe("SELECT NULL")
  })

  it("prints boolean literal", () => {
    const node = withColumns(lit(true))
    expect(printer.print(node).sql).toBe("SELECT TRUE")
  })

  it("prints number literal", () => {
    const node = withColumns(lit(42))
    expect(printer.print(node).sql).toBe("SELECT 42")
  })

  it("prints string literal with escaping", () => {
    const node = withColumns(lit("it's"))
    expect(printer.print(node).sql).toBe("SELECT 'it''s'")
  })

  it("prints function call", () => {
    const node: SelectNode = {
      ...createSelectNode(),
      columns: [fn("COUNT", [star()])],
      from: { type: "table_ref", name: "users" },
    }
    expect(printer.print(node).sql).toBe('SELECT COUNT(*) FROM "users"')
  })

  it("prints function with alias", () => {
    const node = withColumns(fn("COUNT", [star()], "total"))
    expect(printer.print(node).sql).toContain('AS "total"')
  })

  it("prints CAST expression", () => {
    const node = withColumns(cast(col("price"), "INTEGER"))
    expect(printer.print(node).sql).toContain("CAST")
    expect(printer.print(node).sql).toContain("INTEGER")
  })

  it("prints raw SQL", () => {
    const node = withColumns(raw("NOW()"))
    expect(printer.print(node).sql).toBe("SELECT NOW()")
  })

  it("prints raw SQL with params", () => {
    const node = withColumns(raw("$1 + $2", [1, 2]))
    const result = printer.print(node)
    expect(result.sql).toBe("SELECT $1 + $2")
    expect(result.params).toEqual([1, 2])
  })

  it("prints star with table prefix", () => {
    const node = withColumns(star("users"))
    expect(printer.print(node).sql).toContain('"users".*')
  })

  it("prints column with alias", () => {
    const node = withColumns({ type: "column_ref" as const, column: "name", alias: "user_name" })
    expect(printer.print(node).sql).toContain('AS "user_name"')
  })

  it("prints table with schema", () => {
    const node: SelectNode = {
      ...createSelectNode(),
      from: { type: "table_ref", name: "users", schema: "public" },
    }
    const result = printer.print(node)
    expect(result.sql).toContain('"public"."users"')
  })

  it("resets params between prints", () => {
    const node = withColumns(raw("$1", [42]))
    const r1 = printer.print(node)
    const r2 = printer.print(node)
    expect(r1.params).toEqual([42])
    expect(r2.params).toEqual([42])
  })

  it("prints CASE expression", () => {
    const node = withColumns({
      type: "case" as const,
      whens: [{ condition: lit(true), result: lit("yes") }],
      else_: lit("no"),
    })
    const result = printer.print(node)
    expect(result.sql).toContain("CASE")
    expect(result.sql).toContain("WHEN")
    expect(result.sql).toContain("THEN")
    expect(result.sql).toContain("ELSE")
    expect(result.sql).toContain("END")
  })
})

describe("printFunctionCall case policy", () => {
  it("standard SQL fn names uppercase (portable for MSSQL / case-sensitive MySQL)", () => {
    const printer = new PgPrinter()
    // A window-only name would be refused without OVER.
    const fn: FunctionCallNode = { type: "function_call", name: "upper", args: [] }
    const node: SelectNode = {
      ...createSelectNode(),
      from: tableRef("t"),
      columns: [fn],
    }
    const r = printer.print(node)
    expect(r.sql).toContain("UPPER(")
    expect(r.sql).not.toContain("upper(")
  })

  it("user-defined fn names pass through verbatim (preserves mixed-case UDFs)", () => {
    const printer = new PgPrinter()
    const fn: FunctionCallNode = { type: "function_call", name: "my_custom_udf", args: [] }
    const node: SelectNode = {
      ...createSelectNode(),
      from: tableRef("t"),
      columns: [fn],
    }
    const r = printer.print(node)
    expect(r.sql).toContain("my_custom_udf(")
    expect(r.sql).not.toContain("MY_CUSTOM_UDF(")
  })
})

describe("JOIN without ON is rejected (CROSS JOIN must be explicit)", () => {
  const printer = new PgPrinter()

  it("INNER JOIN with no ON throws", () => {
    const node: SelectNode = {
      ...createSelectNode(),
      from: tableRef("a"),
      columns: [{ type: "star" }],
      joins: [
        {
          type: "join",
          joinType: "INNER",
          table: tableRef("b"),
        } satisfies JoinNode,
      ],
    }
    expect(() => printer.print(node)).toThrow(/requires an ON condition/)
  })

  it("CROSS JOIN without ON is valid", () => {
    const node: SelectNode = {
      ...createSelectNode(),
      from: tableRef("a"),
      columns: [{ type: "star" }],
      joins: [
        {
          type: "join",
          joinType: "CROSS",
          table: tableRef("b"),
        } satisfies JoinNode,
      ],
    }
    const r = printer.print(node)
    expect(r.sql).toContain("CROSS JOIN")
  })

  it("INNER JOIN with ON is valid", () => {
    const node: SelectNode = {
      ...createSelectNode(),
      from: tableRef("a"),
      columns: [{ type: "star" }],
      joins: [
        {
          type: "join",
          joinType: "INNER",
          table: tableRef("b"),
          on: eq(col("id", "a"), col("a_id", "b")),
        } satisfies JoinNode,
      ],
    }
    const r = printer.print(node)
    expect(r.sql).toContain("INNER JOIN")
    expect(r.sql).toContain("ON")
  })
})

describe("MERGE subquery source no longer emits double alias", () => {
  it("alias on subquery is dropped; sourceAlias wins", async () => {
    const { createSelectNode } = await import("../../src/ast/nodes.ts")
    const sub: SubqueryNode = {
      type: "subquery",
      query: {
        ...createSelectNode(),
        columns: [{ type: "star" }],
        from: { type: "table_ref", name: "users" },
      },
      alias: "s",
    }
    const merge: MergeNode = createMergeNode({ type: "table_ref", name: "users" }, sub, "s", {
      type: "literal",
      value: true,
    })
    merge.whens.push({
      type: "matched",
      action: "update",
      set: [{ column: "name", value: { type: "literal", value: "x" } }],
    })
    const r = new PgPrinter().print(merge)
    // Exactly one `AS "s"`, not `AS "s" AS "s"`.
    expect(r.sql.match(/AS "s"/g)).toHaveLength(1)
  })
})

describe("INSERT column / value dimension check", () => {
  it("throws when columns.length != values[i].length", () => {
    const node = {
      ...createInsertNode(tableRef("t")),
      columns: ["a", "b", "c"],
      values: [[lit(1), lit(2)]],
    }
    expect(() => new PgPrinter().print(node)).toThrow(/column \/ value count mismatch/)
  })

  it("accepts matching dimensions", () => {
    const node = {
      ...createInsertNode(tableRef("t")),
      columns: ["a", "b"],
      values: [[lit(1), lit(2)]],
    }
    const r = new PgPrinter().print(node)
    // Values may be parameterized or inlined depending on the
    // builder path — just assert it runs without throwing.
    expect(r.sql).toContain('INSERT INTO "t"')
  })
})
