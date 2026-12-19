import { describe, expect, it } from "vitest"

import type { SelectNode } from "../../src/ast/nodes.ts"
import { createSelectNode, tableRef } from "../../src/ast/nodes.ts"
import { createRule, optimize } from "../../src/optimize/optimizer.ts"
import { removeWhereTrue } from "../../src/optimize/rules.ts"

describe("optimize", () => {
  it("runs only the rules it is given", () => {
    const node: SelectNode = {
      ...createSelectNode(),
      from: tableRef("users"),
      columns: [{ type: "star" }],
      where: { type: "literal", value: true },
    }
    expect(optimize(node, { rules: [] })).toBe(node)
    expect((optimize(node, { rules: [removeWhereTrue] }) as SelectNode).where).toBeUndefined()
  })

  it("respects maxIterations", () => {
    let callCount = 0
    const infiniteRule = createRule({
      name: "infinite",
      match: () => true,
      apply: (node) => {
        callCount++
        return { ...node }
      },
    })
    const node: SelectNode = {
      ...createSelectNode(),
      from: tableRef("users"),
      columns: [{ type: "star" }],
    }
    optimize(node, { rules: [infiniteRule], maxIterations: 5 })
    expect(callCount).toBe(5)
  })

  it("custom rules via createRule", () => {
    const addLimit = createRule({
      name: "default-limit",
      match: (node) => node.type === "select" && !(node as SelectNode).limit,
      apply: (node) => ({
        ...(node as SelectNode),
        limit: { type: "literal", value: 1000 },
      }),
    })

    const node: SelectNode = {
      ...createSelectNode(),
      from: tableRef("users"),
      columns: [{ type: "star" }],
    }
    const result = optimize(node, { rules: [addLimit] }) as SelectNode
    expect(result.limit).toBeDefined()
    expect(result.limit!.type).toBe("literal")
  })
})
