import { createMongoAbility, subject } from "@casl/ability"
import type { RawRuleOf, MongoAbility } from "@casl/ability"
import { rulesToAST } from "@casl/ability/extra"
import fc from "fast-check"
import { expect, it } from "vitest"

import type { ExpressionNode } from "../../src/ast/nodes.ts"
import { ucastToExpressionNode } from "../../src/casl/ucast-to-ast.ts"
import type { UcastCondition } from "../../src/casl/ucast-to-ast.ts"
import { buildWhereNode } from "../../src/casl/where.ts"

type Row = Record<"a" | "b" | "c", number>

function evaluate(node: ExpressionNode, row: Row): unknown {
  switch (node.type) {
    case "literal":
    case "param":
      return node.value
    case "column_ref":
      return row[node.column as keyof Row]
    case "unary_op":
      if (node.op === "NOT") return !evaluate(node.operand, row)
      break
    case "in": {
      const value = evaluate(node.expr, row)
      const found = (node.values as ExpressionNode[]).some((v) => evaluate(v, row) === value)
      return found !== node.negated
    }
    case "binary_op": {
      const left = evaluate(node.left, row)
      const right = evaluate(node.right, row)
      switch (node.op) {
        case "AND":
          return left === true && right === true
        case "OR":
          return left === true || right === true
        case "=":
          return left === right
        case "!=":
        case "<>":
          return left !== right
        case ">":
          return (left as number) > (right as number)
        case "<=":
          return (left as number) <= (right as number)
      }
    }
  }
  throw new Error(`no evaluation for ${JSON.stringify(node)}`)
}

const value = fc.integer({ min: 0, max: 2 })
const test = fc.oneof(
  value,
  fc.record({ $ne: value }),
  fc.record({ $gt: value }),
  fc.record({ $lte: value }),
  fc.record({ $in: fc.array(value, { maxLength: 2 }) }),
  fc.record({ $nin: fc.array(value, { maxLength: 2 }) }),
)
const field = fc.constantFrom("a", "b", "c")
const conditions = fc.oneof(
  fc.dictionary(field, test, { minKeys: 1, maxKeys: 2 }),
  fc.record({
    $or: fc.array(fc.dictionary(field, test, { minKeys: 1, maxKeys: 1 }), {
      minLength: 1,
      maxLength: 2,
    }),
  }),
)
// CASL reads a condition's constructor, which the arbitraries' prototype-less objects lack.
const plain = conditions.map((c) => JSON.parse(JSON.stringify(c)) as Record<string, unknown>)
const rule = fc.record({
  action: fc.constantFrom("read", "read", "read", "manage", "update"),
  subject: fc.constantFrom("Post", "Post", "Post", "all", "User"),
  inverted: fc.boolean(),
  conditions: fc.option(plain, { nil: undefined, freq: 4 }),
})
const row = fc.record({ a: value, b: value, c: value })

it("selects exactly the rows the ability allows, for any list of rules", () => {
  fc.assert(
    fc.property(
      fc.array(rule, { maxLength: 7 }),
      fc.array(row, { minLength: 1, maxLength: 8 }),
      (rules, rows) => {
        const ability = createMongoAbility(rules as unknown as RawRuleOf<MongoAbility>[])
        const ours = buildWhereNode(ability, "read", "Post")
        const casl = rulesToAST(ability, "read", "Post")
        expect(ours === null).toBe(casl === null)
        const theirs = casl && ucastToExpressionNode(casl as unknown as UcastCondition)
        for (const r of rows) {
          const allowed = ability.can("read", subject("Post", { ...r }))
          expect(ours !== null && evaluate(ours, r)).toBe(allowed)
          expect(theirs !== null && evaluate(theirs, r)).toBe(allowed)
        }
      },
    ),
    { numRuns: 1000 },
  )
})
