import { createSelectNode } from "../ast/nodes.ts"
import type { ExpressionNode, SelectNode } from "../ast/nodes.ts"
import { unsupportedForm } from "../dialect/features.ts"
import type { Engine } from "../dialect/version.ts"
import { InvalidQueryError } from "../errors.ts"
import { outputOf, resolveOutputKey } from "./order-nulls.ts"
import { rowCountParam } from "./row-count.ts"

const DERIVED = "sumak_d"
const RANK = "sumak_rank"

function isPosition(key: ExpressionNode): boolean {
  return key.type === "literal" || (key.type === "raw" && /^\s*\d+\s*$/.test(key.sql))
}

/** What `WITH TIES` needs on every database. @internal */
export function assertTies(node: SelectNode): void {
  if (!node.withTies) return
  if (!node.limit)
    throw new InvalidQueryError("WITH TIES needs a limit: .limit(n, { withTies: true }).")
  if (node.orderBy.length === 0) {
    throw new InvalidQueryError(
      ".limit(n, { withTies: true }) needs .orderBy(): the ties are the rows with the sort keys of the last one.",
    )
  }
  if (node.lock) {
    throw new InvalidQueryError(".limit(n, { withTies: true }) cannot be combined with .lock().")
  }
}

/**
 * `FETCH FIRST n ROWS WITH TIES` for the engines without it: a row is in when fewer than `n` rows
 * sort before it. Tied rows share a rank, so ordering by it is ordering by the keys.
 *
 * @internal
 */
export function rankedSelect(node: SelectNode, dialect: Engine): SelectNode {
  assertTies(node)
  const refuse = (what: string): never => {
    throw unsupportedForm(dialect, `WITH TIES with ${what}`, ["pg"])
  }
  if (node.offset) refuse("an OFFSET")
  if (node.distinct) refuse("DISTINCT")
  if (node.distinctOn) refuse("DISTINCT ON")
  if (node.setOp) refuse("a set operation")
  if (node.orderBy.some((key) => isPosition(key.expr))) {
    refuse(
      "a column position as the sort key (inside RANK() a number is a value; sort by the column)",
    )
  }

  const names = new Set<string>()
  const columns = node.columns.map((column): ExpressionNode => {
    const name = outputOf(column)?.name
    if (name === undefined)
      return refuse("a column that has no name (list the columns in select())")
    if (names.has(name.toLowerCase())) return refuse(`two columns named ${JSON.stringify(name)}`)
    names.add(name.toLowerCase())
    return { type: "column_ref", column: name }
  })
  if (columns.length === 0) refuse("selectAll() (list the columns in select())")
  if (names.has(RANK)) refuse(`a column named ${RANK}, which the emulation uses`)

  const orderBy = node.orderBy.map((key) => ({
    ...key,
    expr: resolveOutputKey(key.expr, node.columns),
  }))
  const rank: ExpressionNode = {
    type: "window_function",
    fn: { type: "function_call", name: "RANK", args: [] },
    partitionBy: [],
    orderBy,
    alias: RANK,
  }
  const rankColumn: ExpressionNode = { type: "column_ref", column: RANK }
  return {
    ...createSelectNode(),
    ctes: node.ctes,
    columns,
    from: {
      type: "subquery",
      query: {
        ...node,
        ctes: [],
        columns: [...node.columns, rank],
        orderBy: [],
        limit: undefined,
        withTies: undefined,
      },
      alias: DERIVED,
    },
    where: {
      type: "binary_op",
      op: "<=",
      left: rankColumn,
      right: rowCountParam(node.limit!, "limit") ?? node.limit!,
    },
    orderBy: [{ expr: rankColumn, direction: "ASC" }],
  }
}
