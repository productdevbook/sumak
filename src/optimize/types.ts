import type { ASTNode } from "../ast/nodes.ts"

/**
 * A rewrite rule, run only when the instance opts in with `sumak({ optimize: { rules } })`.
 * Rules run before the plugins, repeatedly until none changes the statement.
 *
 * @experimental
 */
export interface RewriteRule {
  /** Unique rule name for debugging and ordering. */
  readonly name: string
  /** Return true if this rule can apply to the given node. */
  match(node: ASTNode): boolean
  /** Apply the rewrite. Must return a new node (never mutate). */
  apply(node: ASTNode): ASTNode
}

export interface OptimizeOptions {
  /** The rules to run, in order. */
  rules: readonly RewriteRule[]
  /** Maximum passes before giving up (prevents infinite loops). Default: 10 */
  maxIterations?: number
}

export const DEFAULT_MAX_ITERATIONS = 10
