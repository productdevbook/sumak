import { describe, expect, it } from "vitest"

import type { BinaryOpNode, SelectNode } from "../../src/ast/nodes.ts"
import { annotateParams } from "../../src/query/param-codecs.ts"
import { bigint } from "../../src/schema/column.ts"
import { selectNode } from "../helpers/nodes.ts"

const tables = { users: { columns: { big: bigint() } } }

const statement: SelectNode = Object.freeze({
  ...selectNode("users"),
  where: Object.freeze({
    type: "binary_op",
    op: "=",
    left: Object.freeze({ type: "column_ref", column: "big" }),
    right: Object.freeze({ type: "param", index: 0, value: 1n }),
  } satisfies BinaryOpNode),
})

const annotated = (frozen?: boolean): BinaryOpNode =>
  annotateParams(statement, tables, "pg", false, undefined, false, false, undefined, frozen).node
    .where as BinaryOpNode

describe("the nodes made for the parameters", () => {
  it("are frozen unless the caller hands them to no one", () => {
    const made = annotated()
    expect(made).not.toBe(statement.where)
    expect(Object.isFrozen(made)).toBe(true)
    expect(Object.isFrozen(made.right)).toBe(true)
  })

  it("hold the same without being frozen, and the statement stays as it was", () => {
    const before = structuredClone({ where: { ...statement.where } })
    expect(annotated(false)).toEqual(annotated())
    expect({ where: { ...statement.where } }).toEqual(before)
  })
})
