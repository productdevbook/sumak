import type { ASTNode, LiteralNode, SelectNode } from "../ast/nodes.ts"
import { inNestedStatement } from "../utils/nested-statement.ts"
import { markStructural } from "./structural.ts"
import type { SumakPlugin } from "./types.ts"

export interface QueryLimitConfig {
  maxRows?: number
}

/**
 * Plugin that adds a LIMIT to a SELECT statement that doesn't already have one. Only the statement
 * itself is limited: a subquery, a CTE, a derived table, the SELECT of an INSERT and the query of a
 * CREATE VIEW keep every row.
 *
 * ```ts
 * import { queryLimit, sumak } from "sumak"
 * import { pgDialect } from "sumak/pg"
 *
 * const db = sumak({ dialect: pgDialect(), schema, plugins: [queryLimit({ maxRows: 500 })] })
 *
 * db.selectFrom("users").select("id").toSQL()
 * // SELECT "id" FROM "users" LIMIT $1
 * // params: [500]
 * ```
 *
 * @internal
 */
export class QueryLimitPlugin implements SumakPlugin {
  readonly name = "query-limit"
  private maxRows: number

  constructor(config?: QueryLimitConfig) {
    this.maxRows = config?.maxRows ?? 1000
    if (new.target === QueryLimitPlugin) markStructural(this)
  }

  transformTree(node: ASTNode): ASTNode {
    if (inNestedStatement()) return node
    if (node.type === "select") return this.transformSelect(node)
    if (node.type === "explain" && node.statement.type === "select") {
      return { ...node, statement: this.transformSelect(node.statement) }
    }
    return node
  }

  private transformSelect(node: SelectNode): SelectNode {
    if (node.limit) return node
    const limit: LiteralNode = { type: "literal", value: this.maxRows }
    return { ...node, limit }
  }
}
