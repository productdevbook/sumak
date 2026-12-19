import type { ASTNode } from "../ast/nodes.ts"
import type { OptimizeOptions, RewriteRule } from "./types.ts"
import { DEFAULT_MAX_ITERATIONS } from "./types.ts"

/** Run the rules over the statement until none of them changes it. */
export function optimize(node: ASTNode, opts: OptimizeOptions): ASTNode {
  const maxIterations = opts.maxIterations ?? DEFAULT_MAX_ITERATIONS
  let result = node
  for (let i = 0; i < maxIterations; i++) {
    const next = applyRules(result, opts.rules)
    if (next === result) break
    result = next
  }
  return result
}

function applyRules(node: ASTNode, rules: readonly RewriteRule[]): ASTNode {
  let result = node
  for (const rule of rules) {
    if (rule.match(result)) result = rule.apply(result)
  }
  return result
}

/**
 * Create a custom rewrite rule.
 *
 * ```ts
 * import { createRule, sumak } from "sumak"
 * import { pgDialect } from "sumak/pg"
 *
 * // Matches every SELECT and returns it unchanged. A real rule returns a new node.
 * const keepSelects = createRule({
 *   name: "keep-selects",
 *   match: (node) => node.type === "select",
 *   apply: (node) => node,
 * })
 *
 * const db = sumak({ dialect: pgDialect(), schema, optimize: { rules: [keepSelects] } })
 * ```
 */
export function createRule(rule: RewriteRule): RewriteRule {
  return rule
}
