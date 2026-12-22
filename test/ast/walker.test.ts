import { describe, expect, it } from "vitest"

import { col, eq, exists, lit } from "../../src/ast/expression.ts"
import type {
  BinaryOpNode,
  ColumnRefNode,
  ExpressionNode,
  SelectNode,
  TableRefNode,
} from "../../src/ast/nodes.ts"
import { createSelectNode, tableRef } from "../../src/ast/nodes.ts"
import { ASTWalker, mapPreserve } from "../../src/ast/walker.ts"
import { createDeleteNode, createInsertNode, createUpdateNode } from "../helpers/nodes.ts"

class IdentityWalker extends ASTWalker {}

class TableRenamingWalker extends ASTWalker {
  constructor(private readonly rename: (t: string) => string) {
    super()
  }
  override visitTableRef(table: TableRefNode): TableRefNode {
    return { ...table, name: this.rename(table.name) }
  }
  override visitSelect(node: SelectNode): SelectNode {
    const base = super.visitSelect(node)
    if (base.from?.type === "table_ref") {
      const from = this.visitTableRef(base.from)
      if (from !== base.from) return { ...base, from }
    }
    return base
  }
}

describe("mapPreserve", () => {
  it("returns the same array when nothing changes, and a copy when one item does", () => {
    const items = [1, 2, 3]
    expect(mapPreserve(items, (n) => n)).toBe(items)
    const seen: number[] = []
    const next = mapPreserve(items, (n) => {
      seen.push(n)
      return n === 2 ? 20 : n
    })
    expect(next).toEqual([1, 20, 3])
    expect(items).toEqual([1, 2, 3])
    expect(seen).toEqual([1, 2, 3])
  })
})

describe("ASTWalker", () => {
  describe("identity preservation", () => {
    it("returns the exact same node when no subclass rewrites anything", () => {
      const w = new IdentityWalker()
      const sel: SelectNode = {
        ...createSelectNode(),
        from: tableRef("users"),
        columns: [col("id"), col("name")],
        where: eq(col("active"), lit(true)),
      }
      const out = w.visitSelect(sel)
      expect(out).toBe(sel)
    })

    it("preserves identity through nested subqueries + EXISTS", () => {
      const w = new IdentityWalker()
      const inner: SelectNode = {
        ...createSelectNode(),
        from: tableRef("posts"),
        columns: [col("id")],
      }
      const outer: SelectNode = {
        ...createSelectNode(),
        from: tableRef("users"),
        where: exists(inner),
      }
      const out = w.visitSelect(outer)
      expect(out).toBe(outer)
    })
  })

  describe("a chain of conditions", () => {
    const chainOf = (length: number): ExpressionNode => {
      let chain = eq(col("c0"), lit(0))
      for (let i = 1; i < length; i++) {
        const right = eq(col(`c${i}`), lit(i))
        chain = { type: "binary_op", op: i % 3 === 0 ? "OR" : "AND", left: chain, right }
      }
      return chain
    }

    it("is walked in order, whatever its length, and kept when nothing changes", () => {
      const seen: string[] = []
      class Columns extends ASTWalker {
        override visitExpression(expr: ExpressionNode): ExpressionNode {
          if (expr.type === "column_ref") seen.push(expr.column)
          return super.visitExpression(expr)
        }
      }
      const chain = chainOf(20_000)
      expect(new Columns().visitExpression(chain)).toBe(chain)
      expect(seen).toEqual(Array.from({ length: 20_000 }, (_, i) => `c${i}`))
    })

    it("is rebuilt only above the condition that changed, with every field of its links", () => {
      class Rename extends ASTWalker {
        override visitExpression(expr: ExpressionNode): ExpressionNode {
          if (expr.type === "column_ref" && expr.column === "c2") return { ...expr, column: "x" }
          return super.visitExpression(expr)
        }
      }
      const chain = { ...chainOf(4), injectedBy: "plugin" } as BinaryOpNode & { injectedBy: string }
      const out = new Rename().visitExpression(chain) as typeof chain
      expect(out).not.toBe(chain)
      expect(out).toMatchObject({ op: "OR", injectedBy: "plugin" })
      expect(out.right).toBe(chain.right)
      const [middle, was] = [out.left, chain.left] as [BinaryOpNode, BinaryOpNode]
      expect(middle.left).toBe(was.left)
      expect(middle.right).toEqual(eq(col("x"), lit(2)))
    })
  })

  describe("deep traversal", () => {
    it("reaches column refs inside WHERE EXISTS (inner SELECT WHERE …)", () => {
      // Track every column this walker sees — proves that a subclass
      // overriding only visitExpression lights up on columns inside a
      // nested EXISTS subquery.
      const seen: string[] = []
      class ColCollector extends ASTWalker {
        override visitExpression(expr: ExpressionNode): ExpressionNode {
          if (expr.type === "column_ref") seen.push(expr.column)
          return super.visitExpression(expr)
        }
      }
      const inner: SelectNode = {
        ...createSelectNode(),
        from: tableRef("posts"),
        where: eq(col("user_id"), col("outer_id")),
      }
      const outer: SelectNode = {
        ...createSelectNode(),
        from: tableRef("users"),
        where: exists(inner),
      }
      new ColCollector().visitSelect(outer)
      expect(seen).toContain("user_id")
      expect(seen).toContain("outer_id")
    })
  })

  describe("rewriting", () => {
    it("replaces column refs in WHERE + columns list", () => {
      class Upper extends ASTWalker {
        override visitExpression(expr: ExpressionNode): ExpressionNode {
          if (expr.type === "column_ref") {
            return { ...expr, column: expr.column.toUpperCase() }
          }
          return super.visitExpression(expr)
        }
      }
      const sel: SelectNode = {
        ...createSelectNode(),
        from: tableRef("users"),
        columns: [col("name")],
        where: eq(col("id"), lit(1)),
      }
      const out = new Upper().visitSelect(sel)
      expect((out.columns[0] as ColumnRefNode).column).toBe("NAME")
      if (out.where?.type === "binary_op") {
        expect((out.where.left as ColumnRefNode).column).toBe("ID")
      }
    })

    it("produces a new parent only when a child changed", () => {
      class RewriteOnce extends ASTWalker {
        count = 0
        override visitExpression(expr: ExpressionNode): ExpressionNode {
          if (expr.type === "column_ref" && expr.column === "target") {
            this.count++
            return { ...expr, column: "renamed" }
          }
          return super.visitExpression(expr)
        }
      }
      const sel: SelectNode = {
        ...createSelectNode(),
        from: tableRef("users"),
        columns: [col("untouched"), col("target"), col("other")],
      }
      const w = new RewriteOnce()
      const out = w.visitSelect(sel)
      expect(w.count).toBe(1)
      expect(out).not.toBe(sel)
      // Untouched column keeps its exact reference.
      expect(out.columns[0]).toBe(sel.columns[0])
      expect(out.columns[2]).toBe(sel.columns[2])
      // Rewritten column is new.
      expect(out.columns[1]).not.toBe(sel.columns[1])
      expect((out.columns[1] as ColumnRefNode).column).toBe("renamed")
    })
  })

  describe("rewriting DML", () => {
    class Upper extends ASTWalker {
      override visitExpression(expr: ExpressionNode): ExpressionNode {
        if (expr.type === "column_ref") return { ...expr, column: expr.column.toUpperCase() }
        return super.visitExpression(expr)
      }
    }

    it("rewrites insert values", () => {
      const node = {
        ...createInsertNode(tableRef("users")),
        columns: ["name"],
        values: [[col("other_col")]],
      }
      const out = new Upper().visitInsert(node)
      expect((out.values[0]![0] as ColumnRefNode).column).toBe("OTHER_COL")
    })

    it("rewrites update set values", () => {
      const node = {
        ...createUpdateNode(tableRef("users")),
        set: [{ column: "name", value: col("old_name") }],
      }
      const out = new Upper().visitUpdate(node)
      expect((out.set[0]!.value as ColumnRefNode).column).toBe("OLD_NAME")
    })

    it("rewrites the delete where clause", () => {
      const node = { ...createDeleteNode(tableRef("users")), where: col("status") }
      const out = new Upper().visitDelete(node)
      expect((out.where as ColumnRefNode).column).toBe("STATUS")
    })
  })

  describe("table rewriting", () => {
    it("prefixes table names via visitTableRef override", () => {
      const w = new TableRenamingWalker((n) => `public.${n}`)
      const sel: SelectNode = { ...createSelectNode(), from: tableRef("users") }
      const out = w.visitSelect(sel)
      expect((out.from as TableRefNode).name).toBe("public.users")
    })
  })
})
