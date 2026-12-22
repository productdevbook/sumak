import { describe, expect, it } from "vitest"

import type { ExpressionNode, InNode, SelectNode } from "../../src/ast/nodes.ts"
import { annotateParams } from "../../src/query/param-codecs.ts"
import { bigint, integer, text } from "../../src/schema/column.ts"
import { selectNode } from "../helpers/nodes.ts"

/** The schema tables, counting how often a column of "users" is looked for. */
function counted() {
  const seen = { lookups: 0 }
  const columns = { id: integer(), big: bigint() }
  const tables = {
    users: {
      get columns() {
        seen.lookups++
        return columns
      },
    },
  }
  return { tables, seen }
}

const list = (length: number, table?: string): SelectNode => ({
  ...selectNode("users"),
  where: {
    type: "in",
    expr: { type: "column_ref", column: "big", ...(table === undefined ? {} : { table }) },
    values: Array.from({ length }, (_, i): ExpressionNode => ({
      type: "param",
      index: 0,
      value: BigInt(i),
    })),
    negated: false,
  },
})

describe("the column of an IN list", () => {
  it.each([undefined, "users"])("is looked up once for every length (qualifier %s)", (table) => {
    const [one, many] = [1, 100].map((length) => {
      const { tables, seen } = counted()
      annotateParams(list(length, table), tables, "pg")
      return seen.lookups
    })
    expect(one).toBeGreaterThan(0)
    expect(many).toBe(one)
  })

  it("gives every value the codec of the column", () => {
    const { tables } = counted()
    const { where } = annotateParams(list(3), tables, "pg").node
    const values = (where as InNode).values as { codec?: unknown; column?: string }[]
    expect(values.map((v) => [v.codec !== undefined, v.column])).toEqual([
      [true, "users.big"],
      [true, "users.big"],
      [true, "users.big"],
    ])
  })

  it("is looked up again where the same node stands in another statement", () => {
    const shared: ExpressionNode = { type: "column_ref", column: "big" }
    const compare = (from: string): SelectNode => ({
      ...selectNode(from),
      where: {
        type: "binary_op",
        op: "=",
        left: shared,
        right: { type: "param", index: 0, value: 1n },
      },
    })
    const tables = {
      users: { columns: { big: bigint() } },
      notes: { columns: { big: text() } },
    }
    const outer = compare("notes")
    outer.columns = [{ type: "subquery", query: compare("users") }]
    const { node } = annotateParams(outer, tables, "pg")
    expect(node.where).toEqual(outer.where)
    const inner = (node.columns[0] as { query: SelectNode }).query
    expect(inner.where).toMatchObject({ right: { column: "users.big" } })
  })
})
