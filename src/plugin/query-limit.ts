import type { ASTNode, LiteralNode, SelectNode } from "../ast/nodes.ts"
import type { SumakPlugin } from "./types.ts"

export interface QueryLimitConfig {
  maxRows?: number
}

/**
 * Plugin that auto-injects a LIMIT on SELECT queries that don't already have one.
 *
 * ```ts
 * import { queryLimit, sumak } from "sumak"
 * import { pgDialect } from "sumak/pg"
 *
 * const db = sumak({ dialect: pgDialect(), schema, plugins: [queryLimit({ maxRows: 500 })] })
 *
 * db.selectFrom("users").select("id").toSQL()
 * // SELECT "id" FROM "users" LIMIT 500
 * ```
 *
 * @internal
 */
export class QueryLimitPlugin implements SumakPlugin {
  readonly name = "query-limit"
  private maxRows: number

  constructor(config?: QueryLimitConfig) {
    this.maxRows = config?.maxRows ?? 1000
  }

  transformNode(node: ASTNode): ASTNode {
    if (node.type !== "select") return node
    return this.transformSelect(node)
  }

  private transformSelect(node: SelectNode): SelectNode {
    if (node.limit) return node
    const limit: LiteralNode = { type: "literal", value: this.maxRows }
    return { ...node, limit }
  }
}
