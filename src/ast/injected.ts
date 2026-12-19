import type { BinaryOpNode, ExpressionNode } from "./nodes.ts"

interface Injected {
  readonly injectedBy?: string
}

/**
 * The plugin that added this conjunct, or `undefined` for one the statement's author wrote.
 *
 * @internal
 */
export function injectedBy(expr: ExpressionNode): string | undefined {
  return (expr as Injected).injectedBy
}

/** @internal */
export function markInjected(expr: ExpressionNode, plugin: string): ExpressionNode {
  const injected: Injected = { injectedBy: plugin }
  return { ...expr, ...injected }
}

function isAnd(expr: ExpressionNode): expr is BinaryOpNode {
  return expr.type === "binary_op" && expr.op === "AND"
}

function conjuncts(expr: ExpressionNode | undefined): ExpressionNode[] {
  const out: ExpressionNode[] = []
  const stack = expr ? [expr] : []
  while (stack.length > 0) {
    const node = stack.pop()!
    if (isAnd(node)) stack.push(node.right, node.left)
    else out.push(node)
  }
  return out
}

/**
 * Mark the conjuncts of `after` that `before` did not have. A plugin that rewrites the author's
 * conjuncts instead of adding some leaves the count unchanged, so nothing is marked.
 *
 * @internal
 */
export function markNewConjuncts(
  before: ExpressionNode | undefined,
  after: ExpressionNode,
  plugin: string,
): ExpressionNode {
  const old = conjuncts(before)
  const known = new Set(old)
  const now = conjuncts(after)
  const added = new Set<ExpressionNode>()
  let budget = now.length - old.length
  for (let i = now.length - 1; i >= 0 && budget > 0; i--) {
    if (known.has(now[i]!)) continue
    added.add(now[i]!)
    budget--
  }
  if (added.size === 0) return after
  const mark = (expr: ExpressionNode): ExpressionNode => {
    if (added.has(expr)) return markInjected(expr, plugin)
    if (!isAnd(expr) || known.has(expr) || expr === before) return expr
    const left = mark(expr.left)
    const right = mark(expr.right)
    return left === expr.left && right === expr.right ? expr : { ...expr, left, right }
  }
  return mark(after)
}
