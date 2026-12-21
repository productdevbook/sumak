import type { ExpressionNode, OrderByNode, SelectNode } from "../ast/nodes.ts"
import { outputName } from "../query/map-names.ts"

export const ORDINAL = "sumak_o"

/** An expression of a select list without the name it is given there. */
export function withoutName(expr: ExpressionNode): ExpressionNode {
  if (expr.type === "aliased_expr") return expr.expr
  return "alias" in expr && expr.alias !== undefined && expr.type !== "subquery"
    ? { ...expr, alias: undefined }
    : expr
}

/**
 * The ordering of a query for a place its output names do not reach (an OVER clause, an
 * aggregate): a key that is an output name becomes the expression behind it.
 */
export function orderKeys(query: SelectNode): OrderByNode[] {
  return query.orderBy.map((key) => {
    const { expr } = key
    if (expr.type !== "column_ref" || expr.table !== undefined) return key
    const output = query.columns.find((c) => c.type !== "star" && outputName(c) === expr.column)
    return output === undefined ? key : { ...key, expr: withoutName(output) }
  })
}

/**
 * The ordering for a select list whose items were converted under their own names: SQL Server would
 * read a bare key as the converted text, so a column of the one source is qualified.
 */
export function qualifiedKeys(query: SelectNode): OrderByNode[] {
  const { from } = query
  if (query.orderBy.length === 0 || query.joins.length > 0 || from === undefined) {
    return orderKeys(query)
  }
  const table = from.type === "table_ref" ? (from.alias ?? from.name) : from.alias
  return orderKeys(query).map((key) =>
    key.expr.type === "column_ref" && key.expr.table === undefined && table !== undefined
      ? { ...key, expr: { ...key.expr, table } }
      : key,
  )
}

/** `query` with the position of each row in its own order as one more column. */
export function withOrdinal(query: SelectNode): SelectNode {
  return {
    ...query,
    columns: [
      ...query.columns,
      {
        type: "window_function",
        fn: { type: "function_call", name: "ROW_NUMBER", args: [] },
        partitionBy: [],
        orderBy: orderKeys(query),
        alias: ORDINAL,
      },
    ],
  }
}
