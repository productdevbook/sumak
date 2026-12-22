import { createSelectNode } from "../ast/nodes.ts"
import type { ExpressionNode, OrderByNode, SelectNode } from "../ast/nodes.ts"
import { outputName } from "../ast/output-name.ts"
import { ASTWalker } from "../ast/walker.ts"
import { unsupportedForm } from "../dialect/features.ts"
import type { Engine } from "../dialect/version.ts"
import { qualifyColumns } from "../plugin/row-scope.ts"
import { isRepeatable } from "./repeatable.ts"

const DERIVED = "sumak_d"
const ROW_NUMBER = "sumak_rn"
const RESERVED = /^sumak_(?:rn|o\d+)$/

/**
 * PostgreSQL's `SELECT DISTINCT ON (keys) …` for an engine without it: the rows are numbered per key
 * in a derived table and row 1 is kept. NULL is placed in the window where PostgreSQL places it,
 * because that placement decides which row is kept. `losesNull` names the keys the engine cannot
 * tell NULL from false in.
 *
 * @internal
 */
export function distinctOnAsRowNumber(
  node: SelectNode,
  engine: Engine,
  losesNull: (expr: ExpressionNode) => boolean = () => false,
): SelectNode {
  const refuse = (what: string): never => {
    throw unsupportedForm(engine, `DISTINCT ON ${what}`, node.lock ? [] : ["pg"])
  }
  if (node.lock) refuse("with a row lock (lock the rows by id in a second statement)")
  if (node.setOp) refuse("in a set operation (name the query with .as() and select from it)")

  const outputs = outputsOf(node, refuse)
  const resolve = (expr: ExpressionNode): ExpressionNode =>
    expr.type === "column_ref" && expr.table === undefined
      ? withoutAlias(outputs.get(expr.column) ?? expr)
      : withoutAlias(expr)

  const keys = unique((node.distinctOn ?? []).map(resolve))
  const terms: OrderByNode[] = []
  for (const term of node.orderBy) {
    const expr = resolve(term.expr)
    if (!terms.some((t) => sameExpression(t.expr, expr))) terms.push({ ...term, expr })
  }
  const isKey = (expr: ExpressionNode): boolean => keys.some((k) => sameExpression(k, expr))
  if (terms.length < keys.length || !terms.slice(0, keys.length).every((t) => isKey(t.expr))) {
    refuse("without an orderBy() that starts with the distinctOn() keys")
  }
  for (const { expr } of terms) {
    if (isPosition(expr)) refuse("ordered by a column position (order by the column)")
    if (losesNull(expr)) refuse("with a condition as a key (use a CASE expression)")
    if (expr.type === "tuple") refuse("with a tuple as a key (list its columns)")
    if (!isRepeatable(expr)) {
      refuse(
        "with a key that is raw SQL, a subquery, a window function or a function that may change between calls (select it in a query named with .as(), then use its column)",
      )
    }
  }

  const plain = (expr: ExpressionNode): ExpressionNode =>
    engine === "mariadb" ? pastAliases(node, expr, outputs, refuse) : expr
  const rest = terms.slice(keys.length).map((t) => ({ ...t, expr: plain(t.expr) }))
  const inner: SelectNode = {
    ...node,
    distinct: false,
    distinctOn: undefined,
    ctes: [],
    orderBy: [],
    limit: undefined,
    withTies: undefined,
    offset: undefined,
    options: undefined,
    columns: [
      ...node.columns,
      ...terms.map((t, i): ExpressionNode => ({
        type: "aliased_expr",
        expr: t.expr,
        alias: `sumak_o${i}`,
      })),
      {
        type: "window_function",
        fn: { type: "function_call", name: "ROW_NUMBER", args: [] },
        partitionBy: keys.map(plain),
        orderBy: windowOrder(rest, engine),
        alias: ROW_NUMBER,
      },
    ],
  }
  return {
    ...createSelectNode(),
    ctes: node.ctes,
    columns: [...outputs.keys()].map((column) => ({ type: "column_ref", column })),
    from: { type: "subquery", query: inner, alias: DERIVED },
    where: {
      type: "binary_op",
      op: "=",
      left: { type: "column_ref", column: ROW_NUMBER },
      right: { type: "literal", value: 1 },
    },
    orderBy: terms.map((t, i) => ({ ...t, expr: { type: "column_ref", column: `sumak_o${i}` } })),
    limit: node.limit,
    withTies: node.withTies,
    offset: node.offset,
    options: node.options,
  }
}

function outputsOf(
  node: SelectNode,
  refuse: (what: string) => never,
): ReadonlyMap<string, ExpressionNode> {
  const outputs = new Map<string, ExpressionNode>()
  const seen = new Set<string>()
  if (node.columns.length === 0) refuse("with SELECT * (name the columns)")
  for (const column of node.columns) {
    if (column.type === "star") refuse("with SELECT * (name the columns)")
    const name = outputName(column)
    if (name === undefined) return refuse("with a column that has no name (give it an alias)")
    const folded = name.toLowerCase()
    if (seen.has(folded)) refuse(`with two columns named "${name}" (give one an alias)`)
    if (RESERVED.test(folded)) refuse(`with a column named "${name}", which sumak uses itself`)
    seen.add(folded)
    outputs.set(name, column)
  }
  return outputs
}

/** MariaDB reads a bare name in a window as the output alias first; the others read the source column. */
function pastAliases(
  node: SelectNode,
  expr: ExpressionNode,
  outputs: ReadonlyMap<string, ExpressionNode>,
  refuse: (what: string) => never,
): ExpressionNode {
  const names = new BareColumns()
  names.visitExpression(expr)
  const hidden = names.found.find((name) =>
    [...outputs].some(
      ([alias, output]) =>
        alias.toLowerCase() === name.toLowerCase() &&
        !(output.type === "column_ref" && output.column === name),
    ),
  )
  if (hidden === undefined) return expr
  const from = node.from
  const source = from?.type === "table_ref" ? (from.alias ?? from.name) : from?.alias
  if (node.joins.length > 0 || source === undefined) {
    refuse(
      `with a key that reads "${hidden}", which is also the name of another output (rename it)`,
    )
  }
  return qualifyColumns(expr, source)
}

class BareColumns extends ASTWalker {
  readonly found: string[] = []

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    if (expr.type === "column_ref" && expr.table === undefined) this.found.push(expr.column)
    return super.visitExpression(expr)
  }
}

function windowOrder(terms: readonly OrderByNode[], engine: Engine): OrderByNode[] {
  if (terms.length === 0) {
    return engine === "mssql"
      ? [{ expr: { type: "raw", sql: "(SELECT NULL)", params: [] }, direction: "ASC" }]
      : []
  }
  return terms.flatMap(({ expr, direction, nulls }): OrderByNode[] => {
    const wanted = nulls ?? (direction === "ASC" ? "LAST" : "FIRST")
    const byDefault = direction === "ASC" ? "FIRST" : "LAST"
    if (wanted === byDefault) return [{ expr, direction }]
    if (engine === "sqlite") return [{ expr, direction, nulls: wanted }]
    return [
      { expr: nullRank(expr, engine), direction: wanted === "LAST" ? "ASC" : "DESC" },
      { expr, direction },
    ]
  })
}

function nullRank(expr: ExpressionNode, engine: Engine): ExpressionNode {
  const isNull: ExpressionNode = { type: "is_null", expr, negated: false }
  if (engine !== "mssql") return isNull
  return {
    type: "case",
    whens: [{ condition: isNull, result: { type: "literal", value: 1 } }],
    else_: { type: "literal", value: 0 },
  }
}

function isPosition(expr: ExpressionNode): boolean {
  return expr.type === "literal" && typeof expr.value === "number"
}

function withoutAlias(expr: ExpressionNode): ExpressionNode {
  if (expr.type === "aliased_expr") return expr.expr
  return "alias" in expr && expr.alias !== undefined ? { ...expr, alias: undefined } : expr
}

function unique(list: readonly ExpressionNode[]): ExpressionNode[] {
  return list.filter((expr, i) => list.findIndex((other) => sameExpression(other, expr)) === i)
}

function sameExpression(a: ExpressionNode, b: ExpressionNode): boolean {
  if (a.type === "column_ref" && b.type === "column_ref") {
    const sameTable = a.table === undefined || b.table === undefined || a.table === b.table
    return a.column === b.column && sameTable
  }
  return sameValue(a, b)
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime()
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const names = new Set([...Object.keys(left), ...Object.keys(right)])
  if (left["type"] === "column_ref" && right["type"] === "column_ref") {
    return sameExpression(a as ExpressionNode, b as ExpressionNode)
  }
  return [...names].every((name) => sameValue(left[name], right[name]))
}
