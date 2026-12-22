import { injectedBy, markInjected } from "../ast/injected.ts"
import type { BinaryOpNode, ExpressionNode, SelectNode } from "../ast/nodes.ts"
import { ASTWalker } from "../ast/walker.ts"
import type { CNF, NormalizeOptions } from "./types.ts"
import { DEFAULT_NORMALIZE_OPTIONS } from "./types.ts"

/** Normalizes one expression; the same object comes back when there is nothing to do. */
export type Step = (expr: ExpressionNode) => ExpressionNode

/** Takes a step on the children of an expression. A query in it is normalized as a statement. */
class Children extends ASTWalker {
  readonly #step: Step

  constructor(step: Step) {
    super()
    this.#step = step
  }

  of(expr: ExpressionNode): ExpressionNode {
    if (expr.type !== "function_call") return super.visitExpression(expr)
    const args = this.visitExpressions(expr.args)
    const filter = expr.filter ? this.#step(expr.filter) : undefined
    return args === expr.args && filter === expr.filter ? expr : { ...expr, args, filter }
  }

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    return this.#step(expr)
  }

  override visitSelect(node: SelectNode): SelectNode {
    return node
  }
}

/**
 * The normalization `options` ask for, as one walk from the leaves up: children are in normal form
 * before their parent is looked at, so no second sweep is needed.
 */
export function stepOf(options: NormalizeOptions = {}): Step {
  const {
    flattenLogical: flatten,
    simplifyTautologies: simplify,
    foldConstants: fold,
  } = { ...DEFAULT_NORMALIZE_OPTIONS, ...options }
  const step: Step = (expr) => {
    switch (expr.type) {
      case "column_ref":
      case "literal":
      case "param":
        return expr
      case "binary_op":
        break
      default:
        return children.of(expr)
    }
    const { op } = expr
    if (flatten && (op === "AND" || op === "OR")) return logicalChain(expr, op, simplify, step)
    const left = step(expr.left)
    const right = step(expr.right)
    if (fold && left.type === "literal" && right.type === "literal") {
      const value = foldInt32(op, left.value, right.value)
      if (value !== undefined) return { type: "literal", value }
    }
    if (simplify && op === "AND") {
      if (isTrue(left)) return right
      if (isTrue(right)) return left
    }
    return left === expr.left && right === expr.right ? expr : { ...expr, left, right }
  }
  const children = new Children(step)
  return step
}

export const DEFAULT_STEP: Step = stepOf()
const TRUE: ExpressionNode = Object.freeze({ type: "literal", value: true })

/**
 * Normalize an expression node. Only exact rewrites, so a normalised predicate selects the same
 * rows on every dialect and keeps every parameter:
 * - Flatten nested AND/OR
 * - Drop constant TRUE conjuncts: `x AND true → x`
 * - Fold integer arithmetic within int32: `1 + 2 → 3`
 */
export function normalizeExpression(expr: ExpressionNode, opts?: NormalizeOptions): ExpressionNode {
  return (opts === undefined ? DEFAULT_STEP : stepOf(opts))(expr)
}

// ── Evaluate: Expression → CNF ──

/**
 * Convert a WHERE expression to Conjunctive Normal Form.
 * Top-level AND, inner OR.
 */
export function toCNF(expr: ExpressionNode): CNF {
  const conjuncts = flattenAnd(expr)
  const clauses = conjuncts.map((c) => flattenOr(c))
  return { clauses }
}

/**
 * Reify a CNF back to an ExpressionNode.
 */
export function fromCNF(cnf: CNF): ExpressionNode | undefined {
  if (cnf.clauses.length === 0) return undefined

  const conjuncts = cnf.clauses.map((disjuncts) => {
    if (disjuncts.length === 0) return undefined
    return disjuncts.reduce((acc: ExpressionNode, d) => ({
      type: "binary_op",
      op: "OR",
      left: acc,
      right: d,
    }))
  })

  const filtered = conjuncts.filter((c): c is ExpressionNode => c !== undefined)
  if (filtered.length === 0) return undefined

  return filtered.reduce((acc: ExpressionNode, c) => ({
    type: "binary_op",
    op: "AND",
    left: acc,
    right: c,
  }))
}

// ── Flatten AND/OR ──

/**
 * Walk a left-skewed AND tree iteratively so deeply nested WHERE
 * clauses (think bulk-generated predicates, 5k+ conditions) don't
 * blow the call stack. Recursive spread would overflow around
 * 10k–15k frames depending on runtime.
 */
function flattenAnd(expr: ExpressionNode): ExpressionNode[] {
  return flattenByOp(expr, "AND")
}

function flattenOr(expr: ExpressionNode): ExpressionNode[] {
  return flattenByOp(expr, "OR")
}

function flattenByOp(expr: ExpressionNode, op: "AND" | "OR"): ExpressionNode[] {
  const out: ExpressionNode[] = []
  const stack: ExpressionNode[] = [expr]
  while (stack.length > 0) {
    const node = stack.pop() as ExpressionNode
    if (node.type === "binary_op" && node.op === op) {
      // Push right first so left is popped first → preserves chain order.
      stack.push(node.right)
      stack.push(node.left)
    } else {
      out.push(node)
    }
  }
  return out
}

/** The operands of `chain` in order when every link sits on the left, as `where()` and `and()` build it. */
function leftOperands(chain: ExpressionNode, op: "AND" | "OR"): ExpressionNode[] | undefined {
  const out: ExpressionNode[] = []
  let node = chain
  while (isLink(node, op)) {
    if (isLink(node.right, op)) return undefined
    out.push(node.right)
    node = node.left
  }
  out.push(node)
  return out.reverse()
}

function isLink(node: ExpressionNode, op: string): node is BinaryOpNode {
  return node.type === "binary_op" && node.op === op
}

/**
 * Flatten nested AND/OR into a left-associative chain: `(a AND (b AND c))` → `(a AND b AND c)`.
 * Returns `expr` itself when it is one and no operand changed.
 */
function logicalChain(
  expr: BinaryOpNode,
  op: "AND" | "OR",
  simplify: boolean,
  step: Step,
): ExpressionNode {
  const left = leftOperands(expr, op)
  const operands = left ?? flattenByOp(expr, op)
  const kept: ExpressionNode[] = []
  let changed = left === undefined
  for (const operand of operands) {
    const next = step(operand)
    if (next !== operand) changed = true
    if (simplify && op === "AND" && isTrue(next)) changed = true
    else if (next !== operand && isLink(next, op)) {
      for (const inner of flattenByOp(next, op)) kept.push(inner)
    } else kept.push(next)
  }
  if (!changed) return expr
  if (kept.length === 0) return TRUE
  if (kept.length === 1) return kept[0]!
  const flat = kept.reduce((acc: ExpressionNode, operand) => ({
    type: "binary_op",
    op,
    left: acc,
    right: operand,
  }))
  const plugin = injectedBy(expr)
  return plugin === undefined ? flat : markInjected(flat, plugin)
}

/** `(a AND (b AND c))` → `(a AND b AND c)`, and nothing else. */
export const flattenLogical: Step = stepOf({ simplifyTautologies: false, foldConstants: false })

// ── Constant folding ──

const INT32_MIN = -2147483648
const INT32_MAX = 2147483647

// Only integer arithmetic every dialect computes exactly: floats round per dialect and type,
// `/` and `%` differ between integer and decimal division, and a result outside int32 would
// overflow (or not) depending on the column type.
function foldInt32(op: string, l: unknown, r: unknown): number | undefined {
  if (!isInt32(l) || !isInt32(r)) return undefined
  let result: number
  switch (op) {
    case "+":
      result = l + r
      break
    case "-":
      result = l - r
      break
    case "*":
      result = l * r
      break
    default:
      return undefined
  }
  return isInt32(result) ? result : undefined
}

function isInt32(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    !Object.is(value, -0) &&
    value >= INT32_MIN &&
    value <= INT32_MAX
  )
}

// ── Helpers ──

function isTrue(expr: ExpressionNode): boolean {
  return expr.type === "literal" && expr.value === true
}
