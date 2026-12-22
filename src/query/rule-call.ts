import { param as rawParam } from "../ast/expression.ts"
import type { CallRules, ExpressionNode } from "../ast/nodes.ts"
import type { Codec } from "../schema/codec.ts"
import { Expression, isExpressionValue } from "./expression.ts"

/** A call whose module says how it prints, binds and reads. @internal */
export function ruleCall<R>(
  name: string,
  args: readonly ExpressionNode[],
  rules: CallRules,
): Expression<R> {
  return new Expression<R>(
    Object.freeze({ type: "function_call", name, args: [...args], rules: Object.freeze(rules) }),
  )
}

/** The node of an expression, or a plain value as a parameter cast to `castType`. @internal */
export function typedOperand(value: unknown, castType: string, codec?: Codec<any>): ExpressionNode {
  if (isExpressionValue(value)) return value.node
  return Object.freeze({ ...rawParam(0, value, codec), castType })
}

/** The node of an expression, or a plain value whose type `CallRules.bind` gives. @internal */
export function openOperand(value: unknown): ExpressionNode {
  return isExpressionValue(value) ? value.node : Object.freeze(rawParam(0, value))
}
