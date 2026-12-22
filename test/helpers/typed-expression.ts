import {
  and as rawAnd,
  between as rawBetween,
  binOp as rawBinOp,
  eq as rawEq,
  gt as rawGt,
  gte as rawGte,
  inList as rawInList,
  isNull as rawIsNull,
  like as rawLike,
  lit as rawLit,
  lt as rawLt,
  lte as rawLte,
  neq as rawNeq,
  not as rawNot,
  or as rawOr,
  param as rawParam,
} from "../../src/ast/expression.ts"
import { brandExpression } from "../../src/ast/typed-expression.ts"
import type { Expression } from "../../src/ast/typed-expression.ts"

/** Wrap a literal value. */
export function typedLit<T extends string | number | boolean | null>(value: T): Expression<T> {
  return brandExpression<T>(rawLit(value))
}

/** Wrap a parameter value. */
export function typedParam<T>(index: number, value: T): Expression<T> {
  return brandExpression<T>(rawParam(index, value))
}

// Comparison operators — enforce matching types

export function typedEq<T>(left: Expression<T>, right: Expression<T>): Expression<boolean> {
  return brandExpression<boolean>(rawEq(left.node, right.node))
}

export function typedNeq<T>(left: Expression<T>, right: Expression<T>): Expression<boolean> {
  return brandExpression<boolean>(rawNeq(left.node, right.node))
}

export function typedGt<T>(left: Expression<T>, right: Expression<T>): Expression<boolean> {
  return brandExpression<boolean>(rawGt(left.node, right.node))
}

export function typedGte<T>(left: Expression<T>, right: Expression<T>): Expression<boolean> {
  return brandExpression<boolean>(rawGte(left.node, right.node))
}

export function typedLt<T>(left: Expression<T>, right: Expression<T>): Expression<boolean> {
  return brandExpression<boolean>(rawLt(left.node, right.node))
}

export function typedLte<T>(left: Expression<T>, right: Expression<T>): Expression<boolean> {
  return brandExpression<boolean>(rawLte(left.node, right.node))
}

export function typedLike(
  left: Expression<string>,
  right: Expression<string>,
): Expression<boolean> {
  return brandExpression<boolean>(rawLike(left.node, right.node))
}

export function typedBetween<T>(
  value: Expression<T>,
  low: Expression<T>,
  high: Expression<T>,
): Expression<boolean> {
  return brandExpression<boolean>(rawBetween(value.node, low.node, high.node))
}

export function typedIn<T>(value: Expression<T>, list: Expression<T>[]): Expression<boolean> {
  return brandExpression<boolean>(
    rawInList(
      value.node,
      list.map((e) => e.node),
    ),
  )
}

export function typedIsNull<T>(value: Expression<T>): Expression<boolean> {
  return brandExpression<boolean>(rawIsNull(value.node))
}

export function typedIsNotNull<T>(value: Expression<T>): Expression<boolean> {
  return brandExpression<boolean>(rawIsNull(value.node, true))
}

// Logical operators — enforce boolean operands

export function typedAnd(
  left: Expression<boolean>,
  right: Expression<boolean>,
): Expression<boolean> {
  return brandExpression<boolean>(rawAnd(left.node, right.node))
}

export function typedOr(
  left: Expression<boolean>,
  right: Expression<boolean>,
): Expression<boolean> {
  return brandExpression<boolean>(rawOr(left.node, right.node))
}

export function typedNot(operand: Expression<boolean>): Expression<boolean> {
  return brandExpression<boolean>(rawNot(operand.node))
}

// Arithmetic — enforce numeric operands

export function typedAdd(left: Expression<number>, right: Expression<number>): Expression<number> {
  return brandExpression<number>(rawBinOp("+", left.node, right.node))
}

export function typedSub(left: Expression<number>, right: Expression<number>): Expression<number> {
  return brandExpression<number>(rawBinOp("-", left.node, right.node))
}

export function typedMul(left: Expression<number>, right: Expression<number>): Expression<number> {
  return brandExpression<number>(rawBinOp("*", left.node, right.node))
}

export function typedDiv(left: Expression<number>, right: Expression<number>): Expression<number> {
  return brandExpression<number>(rawBinOp("/", left.node, right.node))
}
