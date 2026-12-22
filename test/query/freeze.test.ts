import { describe, expect, it } from "vitest"

import type { ExpressionNode } from "../../src/ast/nodes.ts"
import { deepFreeze } from "../../src/query/freeze.ts"
import { selectNode } from "../helpers/nodes.ts"

const param = (value: unknown): ExpressionNode => ({ type: "param", index: 0, value })

describe("deepFreeze", () => {
  it("freezes every leaf and leaves the bound value alone", () => {
    const value = { a: 1 }
    const paramType = { kind: "varchar" as const, length: 5 }
    const leaves: ExpressionNode[] = [
      { type: "column_ref", column: "id" },
      { type: "literal", value: 1 },
      { type: "star" },
      { type: "param", index: 0, value, paramType },
    ]
    deepFreeze(leaves)
    expect(Object.isFrozen(leaves)).toBe(true)
    expect(leaves.every((leaf) => Object.isFrozen(leaf))).toBe(true)
    expect(Object.isFrozen(paramType)).toBe(true)
    expect(Object.isFrozen(value)).toBe(false)
  })

  it("reaches nested statements, rows and both sides of an operator", () => {
    const inner = selectNode("posts", "id")
    const row = [param(1)]
    const node = {
      ...selectNode("users"),
      where: {
        type: "binary_op" as const,
        op: "AND",
        left: { type: "exists" as const, query: inner, negated: false },
        right: { type: "tuple" as const, elements: row },
      },
    }
    deepFreeze(node)
    expect(Object.isFrozen(node.where)).toBe(true)
    expect(Object.isFrozen(inner)).toBe(true)
    expect(Object.isFrozen(inner.columns[0])).toBe(true)
    expect(Object.isFrozen(node.where.right)).toBe(true)
    expect(Object.isFrozen(row)).toBe(true)
    expect(Object.isFrozen(row[0])).toBe(true)
  })

  it("freezes the expressions of raw SQL and not its values", () => {
    const params: unknown[] = [[1]]
    const exprs = [param(1)]
    deepFreeze({ type: "raw", sql: "?", params, exprs })
    expect(Object.isFrozen(exprs[0])).toBe(true)
    expect(Object.isFrozen(params)).toBe(false)
  })

  it("freezes a chain of any length", () => {
    const first: ExpressionNode = param(0)
    let chain: ExpressionNode = first
    for (let i = 1; i < 50_000; i++) {
      chain = { type: "binary_op", op: "AND", left: chain, right: param(i) }
    }
    deepFreeze(chain)
    expect(Object.isFrozen(chain)).toBe(true)
    expect(Object.isFrozen(first)).toBe(true)
  })
})
