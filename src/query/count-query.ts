import type { ColumnRefNode, ExpressionNode, SelectNode } from "../ast/nodes.ts"
import { outputName } from "../ast/output-name.ts"
import { ASTWalker } from "../ast/walker.ts"
import { MissingDriverError, resultTransformer, runOne } from "../driver/execute.ts"
import type { RunOptions } from "../driver/execute.ts"
import { InvalidQueryError } from "../errors.ts"
import { deriveResultContext } from "../plugin/result-context.ts"
import { schemaTableKeys } from "../plugin/table-key.ts"
import { cutsRows, hasDistinctOn } from "../printer/set-operation.ts"
import type { QueryContext } from "./context.ts"
import { deepFreeze } from "./freeze.ts"
import type { ScopeSource } from "./known-columns.ts"

const COUNT: ExpressionNode = Object.freeze({
  type: "function_call",
  name: "COUNT",
  args: [Object.freeze({ type: "star" as const })],
  alias: "count",
})

const ONE: ExpressionNode = Object.freeze({
  type: "aliased_expr",
  expr: Object.freeze({ type: "literal" as const, value: 1 }),
  alias: "sumak_one",
})

class Finder extends ASTWalker {
  found = false
  readonly #matches: (expr: ExpressionNode) => boolean

  constructor(matches: (expr: ExpressionNode) => boolean) {
    super()
    this.#matches = matches
  }

  override visitSelect(node: SelectNode): SelectNode {
    return node
  }

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    if (this.#matches(expr)) this.found = true
    return this.found ? expr : super.visitExpression(expr)
  }
}

function anyIn(exprs: readonly ExpressionNode[], matches: (expr: ExpressionNode) => boolean) {
  const finder = new Finder(matches)
  for (const expr of exprs) finder.visitExpression(expr)
  return finder.found
}

/** An item that can be an aggregate or return a set, so leaving it out may change the row count. */
const mayChangeRows = (expr: ExpressionNode): boolean =>
  expr.type === "function_call" || expr.type === "window_function" || expr.type === "raw"

const ownName = (expr: ExpressionNode): boolean =>
  expr.type === "column_ref" && (expr.alias === undefined || expr.alias === expr.column)

/** Whether `1` can stand for the select list: the rows and the other clauses do not depend on it. */
function replaceable(query: SelectNode): boolean {
  if (query.distinct || query.distinctOn || query.setOp || query.withTies) return false
  if (anyIn(query.columns, mayChangeRows)) return false
  const aliases = new Set(query.columns.flatMap((c) => (ownName(c) ? [] : (outputName(c) ?? []))))
  const readers = [
    ...query.groupBy,
    ...(query.having === undefined ? [] : [query.having]),
    ...query.orderBy.map((o) => o.expr),
  ]
  return !anyIn(
    readers,
    (expr) =>
      expr.type === "raw" ||
      (expr.type === "column_ref" &&
        (expr as ColumnRefNode).table === undefined &&
        aliases.has(expr.column)),
  )
}

/** A derived table needs one name per column, and no two the same. */
function assertColumnsNamed(query: SelectNode, sources: readonly ScopeSource[]): void {
  const seen = new Set<string>()
  const add = (name: string | undefined): void => {
    if (name === undefined) {
      throw new InvalidQueryError(
        "count() wraps the query, so every column needs a name: use .as().",
      )
    }
    if (seen.has(name)) {
      throw new InvalidQueryError(
        `count() wraps the query, so its columns need different names: "${name}" is there twice.`,
      )
    }
    seen.add(name)
  }
  const columns = query.columns.length === 0 ? [{ type: "star" as const }] : query.columns
  for (const item of columns) {
    if (item.type !== "star") {
      add(outputName(item))
      continue
    }
    for (const source of sources) {
      if (item.table !== undefined && item.table !== source.alias) continue
      for (const name of source.columns?.names() ?? []) add(name)
    }
  }
}

/** `SELECT COUNT(*)` over the rows of one table: the query is `FROM t WHERE …` and nothing else. */
export function countRows(query: SelectNode): SelectNode {
  return deepFreeze({ ...query, columns: [COUNT] })
}

/**
 * `SELECT COUNT(*)` over the rows a query returns. SQL Server takes neither WITH nor a bare
 * ORDER BY inside a derived table, so the CTEs move out and an ordering no limit needs is dropped.
 */
export function countOf(query: SelectNode, sources: readonly ScopeSource[]): SelectNode {
  const inner: SelectNode = { ...query, ctes: [] }
  delete inner.lock
  delete inner.label
  delete inner.options
  // The databases without DISTINCT ON number the rows by this ordering.
  if (!hasDistinctOn(inner) && !cutsRows(inner)) inner.orderBy = []
  if (replaceable(inner)) inner.columns = [ONE]
  else assertColumnsNamed(inner, sources)
  const node: SelectNode = {
    type: "select",
    distinct: false,
    columns: [COUNT],
    from: { type: "subquery", query: inner, alias: "sumak_count" },
    joins: [],
    groupBy: [],
    orderBy: [],
    ctes: query.ctes,
  }
  if (query.label !== undefined) node.label = query.label
  if (query.options !== undefined) node.options = query.options
  return deepFreeze(node)
}

/** Runs a query made by {@link countRows} or {@link countOf}. */
export async function runCount(
  ctx: QueryContext,
  node: SelectNode,
  options?: RunOptions,
): Promise<number> {
  const exec = ctx.executor
  if (!exec) throw new MissingDriverError()
  const row = await runOne(
    exec.driver(),
    ctx.compile(node),
    resultTransformer(exec, deriveResultContext(node, schemaTableKeys(ctx.schema))),
    options,
    exec.runContext?.(),
  )
  return row["count"] as number
}
