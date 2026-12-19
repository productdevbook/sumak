import type {
  BetweenNode,
  BinaryOpNode,
  CastNode,
  ColumnRefNode,
  ExistsNode,
  ExpressionNode,
  FunctionCallNode,
  InNode,
  IsJsonNode,
  IsNullNode,
  LiteralNode,
  ParamNode,
  RawNode,
  SelectNode,
  StarNode,
  SubqueryNode,
  UnaryOpNode,
} from "./nodes.ts"

/** @internal */
export function col(column: string, table?: string): ColumnRefNode {
  return { type: "column_ref", column, table }
}

/** @internal */
export function lit(value: string | number | boolean | null): LiteralNode {
  return { type: "literal", value }
}

/** @internal */
export function star(table?: string): StarNode {
  return { type: "star", table }
}

/** @internal */
export function param(
  index: number,
  value: unknown,
  codec?: ParamNode["codec"],
  column?: string,
): ParamNode {
  return codec === undefined
    ? { type: "param", index, value }
    : { type: "param", index, value, codec, column }
}

/** @internal */
export function raw(sql: string, params: unknown[] = []): RawNode {
  return { type: "raw", sql, params }
}

/** @internal */
export function subquery(query: SelectNode, alias?: string): SubqueryNode {
  return { type: "subquery", query, alias }
}

/** @internal */
export function fn(name: string, args: ExpressionNode[], alias?: string): FunctionCallNode {
  return { type: "function_call", name, args, alias }
}

/** @internal */
export function binOp(op: string, left: ExpressionNode, right: ExpressionNode): BinaryOpNode {
  return { type: "binary_op", op, left, right }
}

function unaryOp(
  op: string,
  operand: ExpressionNode,
  position: "prefix" | "postfix" = "prefix",
): UnaryOpNode {
  return { type: "unary_op", op, operand, position }
}

/** @internal */
export function and(left: ExpressionNode, right: ExpressionNode): BinaryOpNode {
  return binOp("AND", left, right)
}

/** @internal */
export function or(left: ExpressionNode, right: ExpressionNode): BinaryOpNode {
  return binOp("OR", left, right)
}

/** @internal */
export function eq(left: ExpressionNode, right: ExpressionNode): BinaryOpNode {
  return binOp("=", left, right)
}

/** @internal */
export function neq(left: ExpressionNode, right: ExpressionNode): BinaryOpNode {
  return binOp("!=", left, right)
}

/** @internal */
export function gt(left: ExpressionNode, right: ExpressionNode): BinaryOpNode {
  return binOp(">", left, right)
}

/** @internal */
export function gte(left: ExpressionNode, right: ExpressionNode): BinaryOpNode {
  return binOp(">=", left, right)
}

/** @internal */
export function lt(left: ExpressionNode, right: ExpressionNode): BinaryOpNode {
  return binOp("<", left, right)
}

/** @internal */
export function lte(left: ExpressionNode, right: ExpressionNode): BinaryOpNode {
  return binOp("<=", left, right)
}

/** @internal */
export function like(expr: ExpressionNode, pattern: ExpressionNode): BinaryOpNode {
  return binOp("LIKE", expr, pattern)
}

/** @internal */
export function between(
  expr: ExpressionNode,
  low: ExpressionNode,
  high: ExpressionNode,
  negated = false,
): BetweenNode {
  return { type: "between", expr, low, high, negated }
}

/** @internal */
export function inList(
  expr: ExpressionNode,
  values: ExpressionNode[] | SelectNode,
  negated = false,
): InNode {
  return { type: "in", expr, values, negated }
}

/** @internal */
export function isNull(expr: ExpressionNode, negated = false): IsNullNode {
  return { type: "is_null", expr, negated }
}

/** @internal */
export function isJson(
  expr: ExpressionNode,
  opts?: { kind?: "value" | "scalar" | "array" | "object"; negated?: boolean },
): IsJsonNode {
  return { type: "is_json", expr, kind: opts?.kind, negated: opts?.negated === true }
}

/** @internal */
export function cast(expr: ExpressionNode, dataType: string): CastNode {
  return { type: "cast", expr, dataType }
}

/** @internal */
export function exists(query: SelectNode, negated = false): ExistsNode {
  return { type: "exists", query, negated }
}

/** @internal */
export function not(operand: ExpressionNode): UnaryOpNode {
  return unaryOp("NOT", operand)
}
