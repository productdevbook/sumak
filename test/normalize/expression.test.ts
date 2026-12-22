import { describe, expect, it } from "vitest"

import { and, col, eq, lit, or, param } from "../../src/ast/expression.ts"
import type { BinaryOpNode, ExpressionNode, LiteralNode } from "../../src/ast/nodes.ts"
import { createSelectNode, tableRef } from "../../src/ast/nodes.ts"
import {
  fromCNF,
  normalizeExpression,
  toCNF,
  flattenLogical,
} from "../../src/normalize/expression.ts"

describe("the children of an expression", () => {
  const sum: ExpressionNode = { type: "binary_op", op: "+", left: lit(1), right: lit(2) }
  const query = { ...createSelectNode(), from: tableRef("t"), where: and(sum, lit(true)) }
  const three = lit(3)

  it.each<[string, ExpressionNode, ExpressionNode]>([
    [
      "the arguments and the filter of a call",
      { type: "function_call", name: "f", args: [sum], filter: sum },
      { type: "function_call", name: "f", args: [three], filter: three },
    ],
    [
      "a tuple in a raw expression",
      { type: "raw", sql: "?", params: [], exprs: [{ type: "tuple", elements: [sum] }] },
      { type: "raw", sql: "?", params: [], exprs: [{ type: "tuple", elements: [three] }] },
    ],
    [
      "the branches of a CASE",
      { type: "case", whens: [{ condition: sum, result: col("a") }], else_: sum },
      { type: "case", whens: [{ condition: three, result: col("a") }], else_: three },
    ],
    [
      "the operand of IN (SELECT ...), not its query",
      { type: "in", expr: sum, values: query, negated: false },
      { type: "in", expr: three, values: query, negated: false },
    ],
  ])("are normalized: %s", (_name, expr, expected) => {
    expect(normalizeExpression(expr)).toEqual(expected)
  })

  it.each<[string, ExpressionNode]>([
    [
      "the ORDER BY of a call",
      {
        type: "function_call",
        name: "array_agg",
        args: [col("a")],
        orderBy: [{ expr: sum, direction: "ASC" }],
      },
    ],
    [
      "WITHIN GROUP of a call",
      {
        type: "function_call",
        name: "mode",
        args: [],
        withinGroup: [{ expr: sum, direction: "ASC" }],
      },
    ],
    ["the query of EXISTS", { type: "exists", query, negated: false }],
    ["a scalar subquery", { type: "subquery", query }],
    ["a list of parameters", { type: "in", expr: col("a"), values: [param(0, 1)], negated: false }],
  ])("are left alone, and the same object comes back: %s", (_name, expr) => {
    expect(normalizeExpression(expr)).toBe(expr)
  })
})

describe("normalizeExpression", () => {
  describe("flatten AND/OR", () => {
    it("flattens nested AND", () => {
      // (a = 1 AND (b = 2 AND c = 3))
      const expr = and(eq(col("a"), lit(1)), and(eq(col("b"), lit(2)), eq(col("c"), lit(3))))
      const result = normalizeExpression(expr)
      // Should be a left-associative chain: ((a=1 AND b=2) AND c=3)
      expect(result.type).toBe("binary_op")
      const r = result as BinaryOpNode
      expect(r.op).toBe("AND")
      expect(r.right.type).toBe("binary_op") // c = 3
    })

    it("flattens nested OR", () => {
      const expr = or(eq(col("a"), lit(1)), or(eq(col("b"), lit(2)), eq(col("c"), lit(3))))
      const result = normalizeExpression(expr)
      expect(result.type).toBe("binary_op")
      expect((result as BinaryOpNode).op).toBe("OR")
    })
  })

  describe("repeated predicates", () => {
    it("keeps every AND clause, also a repeated one", () => {
      const a = eq(col("a"), lit(1))
      const b = eq(col("b"), lit(2))
      const expr = and(a, and(b, eq(col("a"), lit(1))))
      const result = normalizeExpression(expr)

      expect(flattenAndResult(result).length).toBe(3)
    })
  })

  describe("simplify tautologies", () => {
    it("x AND true → x", () => {
      const expr = and(eq(col("a"), lit(1)), lit(true) as ExpressionNode)
      const result = normalizeExpression(expr)
      expect(result.type).toBe("binary_op")
      expect((result as BinaryOpNode).op).toBe("=")
    })

    it("x AND false keeps x, so no parameter is lost", () => {
      const expr = and(eq(col("a"), lit(1)), lit(false) as ExpressionNode)
      const result = normalizeExpression(expr)
      expect(result.type).toBe("binary_op")
      expect((result as BinaryOpNode).op).toBe("AND")
    })

    it("x OR true keeps x, so no parameter is lost", () => {
      const expr = or(eq(col("a"), lit(1)), lit(true) as ExpressionNode)
      const result = normalizeExpression(expr)
      expect(result.type).toBe("binary_op")
      expect((result as BinaryOpNode).op).toBe("OR")
    })

    it("x OR false is left as written", () => {
      const expr = or(eq(col("a"), lit(1)), lit(false) as ExpressionNode)
      const result = normalizeExpression(expr)
      expect(result).toBe(expr)
    })
  })

  describe("constant folding", () => {
    it("folds 1 + 2 → 3", () => {
      const expr: BinaryOpNode = {
        type: "binary_op",
        op: "+",
        left: lit(1),
        right: lit(2),
      }
      const result = normalizeExpression(expr)
      expect(result.type).toBe("literal")
      expect((result as LiteralNode).value).toBe(3)
    })

    it("folds 10 * 5 → 50", () => {
      const expr: BinaryOpNode = {
        type: "binary_op",
        op: "*",
        left: lit(10),
        right: lit(5),
      }
      const result = normalizeExpression(expr)
      expect(result.type).toBe("literal")
      expect((result as LiteralNode).value).toBe(50)
    })

    it("does NOT fold `||` — dialect semantics differ (pg/sqlite concat vs mysql OR vs mssql invalid)", () => {
      const expr: BinaryOpNode = {
        type: "binary_op",
        op: "||",
        left: lit("hello "),
        right: lit("world"),
      }
      const result = normalizeExpression(expr)
      // Expression must remain intact so the printer can route to the
      // correct dialect semantics. Folding here would change meaning on
      // MySQL (default sql_mode: `||` = logical OR, not concat).
      expect(result.type).toBe("binary_op")
    })

    it("does not fold division by zero", () => {
      const expr: BinaryOpNode = {
        type: "binary_op",
        op: "/",
        left: lit(10),
        right: lit(0),
      }
      const result = normalizeExpression(expr)
      expect(result.type).toBe("binary_op") // unchanged
    })
  })

  describe("passes that are not exact are absent", () => {
    it("NOT NOT x is left as written", () => {
      const inner = eq(col("a"), lit(1))
      const expr: ExpressionNode = {
        type: "unary_op",
        op: "NOT",
        operand: { type: "unary_op", op: "NOT", operand: inner, position: "prefix" },
        position: "prefix",
      }
      expect(normalizeExpression(expr)).toBe(expr)
    })

    it("1 = x keeps the literal on the left", () => {
      const expr = eq(lit(1), col("a"))
      expect(normalizeExpression(expr)).toBe(expr)
    })

    it("does not fold floating point", () => {
      const expr: BinaryOpNode = { type: "binary_op", op: "+", left: lit(0.1), right: lit(0.2) }
      expect(normalizeExpression(expr)).toBe(expr)
    })

    it("does not fold integers outside int32", () => {
      const over: BinaryOpNode = {
        type: "binary_op",
        op: "+",
        left: lit(2147483647),
        right: lit(1),
      }
      const big: BinaryOpNode = { type: "binary_op", op: "*", left: lit(3000000000), right: lit(1) }
      expect(normalizeExpression(over)).toBe(over)
      expect(normalizeExpression(big)).toBe(big)
    })

    it("folds integer subtraction within int32", () => {
      const expr: BinaryOpNode = { type: "binary_op", op: "-", left: lit(10), right: lit(4) }
      expect(normalizeExpression(expr)).toEqual({ type: "literal", value: 6 })
    })
  })

  describe("one walk", () => {
    const TRUE = lit(true)
    const a = eq(col("a"), lit(1))
    const b = eq(col("b"), lit(2))
    const c = eq(col("c"), lit(3))

    it("flattens what dropping TRUE brings up into the chain around it", () => {
      const expr = or(and(TRUE, or(a, b)), c)
      expect(normalizeExpression(expr)).toEqual(or(or(a, b), c))
    })

    it("drops every TRUE of a chain and leaves the last condition alone", () => {
      expect(normalizeExpression(and(TRUE, and(a, TRUE)))).toBe(a)
      expect(normalizeExpression(and(TRUE, and(TRUE, TRUE)))).toEqual(TRUE)
    })

    it("folds inside a condition of a chain and keeps the other ones", () => {
      const sum: BinaryOpNode = { type: "binary_op", op: "+", left: lit(1), right: lit(2) }
      const out = normalizeExpression(and(a, eq(col("n"), sum))) as BinaryOpNode
      expect(out).toEqual(and(a, eq(col("n"), lit(3))))
      expect(out.left).toBe(a)
    })

    it("returns a chain that is in normal form itself, whatever its length", () => {
      let chain: ExpressionNode = a
      for (let i = 0; i < 20_000; i++) {
        chain = { type: "binary_op", op: "AND", left: chain, right: b }
      }
      expect(normalizeExpression(chain)).toBe(chain)
    })

    it("keeps the mark of the plugin that added a rewritten condition", () => {
      const marked = { ...or(a, or(b, c)), injectedBy: "multi-tenant" } as ExpressionNode
      expect(normalizeExpression(marked)).toEqual({
        ...or(or(a, b), c),
        injectedBy: "multi-tenant",
      })
    })
  })

  describe("options", () => {
    it("without flattenLogical still drops TRUE and keeps the grouping", () => {
      const [a, b, c] = ["a", "b", "c"].map((name) => eq(col(name), lit(1)))
      const nested = and(a!, and(b!, c!))
      expect(normalizeExpression(nested, { flattenLogical: false })).toBe(nested)
      expect(normalizeExpression(and(nested, lit(true)), { flattenLogical: false })).toBe(nested)
    })

    it("without simplifyTautologies keeps TRUE", () => {
      const expr = and(eq(col("a"), lit(1)), lit(true))
      expect(normalizeExpression(expr, { simplifyTautologies: false })).toBe(expr)
    })

    it("can disable specific normalizations", () => {
      const expr: BinaryOpNode = {
        type: "binary_op",
        op: "+",
        left: lit(1),
        right: lit(2),
      }
      const result = normalizeExpression(expr, { foldConstants: false })
      expect(result.type).toBe("binary_op") // not folded
    })
  })
})

describe("toCNF / fromCNF", () => {
  it("converts AND to CNF", () => {
    const expr = and(eq(col("a"), lit(1)), eq(col("b"), lit(2)))
    const cnf = toCNF(expr)
    expect(cnf.clauses.length).toBe(2)
    expect(cnf.clauses[0].length).toBe(1)
    expect(cnf.clauses[1].length).toBe(1)
  })

  it("roundtrips through CNF", () => {
    const expr = and(eq(col("a"), lit(1)), eq(col("b"), lit(2)))
    const cnf = toCNF(expr)
    const result = fromCNF(cnf)
    expect(result).toBeDefined()
    expect(result!.type).toBe("binary_op")
  })

  it("handles empty CNF", () => {
    expect(fromCNF({ clauses: [] })).toBeUndefined()
  })

  it("converts OR within AND to CNF", () => {
    // (a = 1 OR a = 2) AND b = 3
    const expr = and(or(eq(col("a"), lit(1)), eq(col("a"), lit(2))), eq(col("b"), lit(3)))
    const cnf = toCNF(expr)
    expect(cnf.clauses.length).toBe(2)
    expect(cnf.clauses[0].length).toBe(2) // a=1 OR a=2
    expect(cnf.clauses[1].length).toBe(1) // b=3
  })
})

// Helper
function flattenAndResult(expr: ExpressionNode): ExpressionNode[] {
  if (expr.type === "binary_op" && (expr as BinaryOpNode).op === "AND") {
    const b = expr as BinaryOpNode
    return [...flattenAndResult(b.left), ...flattenAndResult(b.right)]
  }
  return [expr]
}

describe("normalize — EXISTS predicates over different subqueries", () => {
  it("two different EXISTS predicates are not collapsed", async () => {
    const { normalizeExpression } = await import("../../src/normalize/expression.ts")
    const left: ExpressionNode = {
      type: "exists",
      negated: false,
      query: {
        ...createSelectNode(),
        from: tableRef("a"),
        columns: [{ type: "star" }],
      },
    }
    const right: ExpressionNode = {
      type: "exists",
      negated: false,
      query: {
        ...createSelectNode(),
        from: tableRef("b"),
        columns: [{ type: "star" }],
      },
    }
    const and: ExpressionNode = { type: "binary_op", op: "AND", left, right }
    const after = normalizeExpression(and)
    expect(after.type).toBe("binary_op")
  })
})

describe("flattenAnd / flattenOr iterative — no stack overflow on 10k-deep chains", () => {
  it("left-skewed AND chain of 10000 nodes flattens without overflow", () => {
    // Build `leaf AND leaf AND ... AND leaf` left-associatively.
    const leaf: ExpressionNode = eq(col("x"), param(0, 1))
    let expr: ExpressionNode = leaf
    for (let i = 0; i < 10000; i++) {
      expr = { type: "binary_op", op: "AND", left: expr, right: leaf }
    }
    // Should not throw RangeError.
    const flat = flattenLogical(expr)
    expect(flat.type).toBe("binary_op")
  })
})

describe("flattenAnd / flattenOr preserve order", () => {
  it("deep OR chain also flattens without overflow", () => {
    const leaf: ExpressionNode = eq(col("x"), param(0, 1))
    let expr: ExpressionNode = leaf
    for (let i = 0; i < 10000; i++) {
      expr = { type: "binary_op", op: "OR", left: expr, right: leaf }
    }
    // No throw is the assertion.
    flattenLogical(expr)
  })
})

describe("constant folding preserves SQL integer division semantics", () => {
  it("5 / 2 is NOT folded (integer division in SQL = 2, JS = 2.5)", () => {
    const expr = {
      type: "binary_op" as const,
      op: "/",
      left: { type: "literal" as const, value: 5 },
      right: { type: "literal" as const, value: 2 },
    }
    const folded = normalizeExpression(expr)
    // Binary op must remain intact, not collapse to literal 2.5.
    expect(folded.type).toBe("binary_op")
  })

  it("5 % 2 is NOT folded when both operands are integers", () => {
    const expr = {
      type: "binary_op" as const,
      op: "%",
      left: { type: "literal" as const, value: 5 },
      right: { type: "literal" as const, value: 2 },
    }
    const folded = normalizeExpression(expr)
    expect(folded.type).toBe("binary_op")
  })

  it("5.5 / 2 is NOT folded (floating point rounds per dialect and type)", () => {
    const expr = {
      type: "binary_op" as const,
      op: "/",
      left: { type: "literal" as const, value: 5.5 },
      right: { type: "literal" as const, value: 2 },
    }
    const folded = normalizeExpression(expr)
    expect(folded.type).toBe("binary_op")
  })

  it("5 + 2 (addition) still folds — semantics are identical in JS and SQL", () => {
    const expr = {
      type: "binary_op" as const,
      op: "+",
      left: { type: "literal" as const, value: 5 },
      right: { type: "literal" as const, value: 2 },
    }
    const folded = normalizeExpression(expr)
    expect(folded).toEqual({ type: "literal", value: 7 })
  })
})

describe("Constant folding does not fold || (dialect-divergent semantics)", () => {
  it("'a' || 'b' stays as a binary_op", () => {
    const folded = normalizeExpression({
      type: "binary_op",
      op: "||",
      left: { type: "literal", value: "a" },
      right: { type: "literal", value: "b" },
    })
    expect(folded.type).toBe("binary_op")
  })
})
