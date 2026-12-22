import { bindsValue, groupedExpressions, sharesValue } from "../ast/group-values.ts"
import type { ExpressionNode, NamedWindow, SelectNode, WindowFunctionNode } from "../ast/nodes.ts"
import { outputName, withoutAlias } from "../ast/output-name.ts"
import { sameExpression } from "../ast/same-expression.ts"
import { ASTWalker } from "../ast/walker.ts"
import { unsupportedForm } from "../dialect/features.ts"
import type { Engine } from "../dialect/version.ts"
import { AGGREGATE_FUNCTIONS } from "./function-tables.ts"

const AGGREGATES: ReadonlySet<string> = new Set([
  ...AGGREGATE_FUNCTIONS,
  "JSON_ARRAYAGG",
  "JSON_OBJECTAGG",
])

class FindAggregate extends ASTWalker {
  found = false

  override visitSelect(node: SelectNode): SelectNode {
    return node
  }

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    if (
      expr.type === "window_function" ||
      (expr.type === "function_call" && AGGREGATES.has(expr.name.toUpperCase()))
    ) {
      this.found = true
    }
    return this.found ? expr : super.visitExpression(expr)
  }
}

/** Such an output is not what a GROUP BY of its name means: the name is that of a column. */
function isAggregated(expr: ExpressionNode): boolean {
  const aggregate = new FindAggregate()
  aggregate.visitExpression(expr)
  return aggregate.found
}

/** Puts `MAX()` around the copies of the keys, unless they stand in an aggregate already. */
class AggregateCopies extends ASTWalker {
  readonly #keys: readonly ExpressionNode[]
  readonly #refusedIn: Engine | undefined

  constructor(keys: readonly ExpressionNode[], refusedIn: Engine | undefined) {
    super()
    this.#keys = keys
    this.#refusedIn = refusedIn
  }

  override visitSelect(node: SelectNode): SelectNode {
    return node
  }

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    const plain = withoutAlias(expr)
    if (this.#keys.some((key) => sameExpression(key, plain))) {
      if (this.#refusedIn !== undefined) {
        throw unsupportedForm(
          this.#refusedIn,
          "ROLLUP of an expression that binds a value and is used again (select it in a query named with .as(), then group by its column)",
          ["pg", "mssql"],
        )
      }
      return { type: "function_call", name: "MAX", args: [plain], alias: outputName(expr) }
    }
    if (expr.type === "window_function") return this.#window(expr)
    if (expr.type === "function_call" && AGGREGATES.has(expr.name.toUpperCase())) return expr
    return super.visitExpression(expr)
  }

  /** A window runs over the groups, so its own function is no aggregate of their rows. */
  #window(expr: WindowFunctionNode): WindowFunctionNode {
    return {
      ...expr,
      fn: { ...expr.fn, args: expr.fn.args.map((arg) => this.visitExpression(arg)) },
      partitionBy: expr.partitionBy.map((e) => this.visitExpression(e)),
      orderBy: expr.orderBy.map((o) => this.visitOrderBy(o)),
    }
  }

  named(window: NamedWindow): NamedWindow {
    return this.visitNamedWindow(window)
  }
}

/**
 * The SELECT without copies of a grouped or distinct expression MySQL would not know as one. HAVING
 * reads no column that is not selected, and in a prepared statement every copy of an expression
 * that binds a value is an expression of its own. GROUP BY and ORDER BY then name the place of
 * the output; elsewhere `MAX()` gives the one value of the group.
 */
export function withoutGroupCopies(node: SelectNode, engine: Engine): SelectNode {
  if (node.groupBy.length === 0 && !node.distinct) return node
  const grouped = groupedExpressions(node).filter((key) => !isAggregated(key))
  const shared = grouped.filter(sharesValue)
  const distinct = node.distinct ? node.columns.map(withoutAlias).filter(sharesValue) : []
  const rollup = node.groupBy.some((item) => item.type === "grouping")
  // A copy with other values prints another text, which the statement cache must be able to tell.
  const plain = node.having && !rollup ? grouped.filter((key) => !bindsValue(key)) : []
  if (shared.length + distinct.length + plain.length === 0) return node

  const starred = node.columns.findIndex((c) => c.type === "star")
  const outputs = (starred < 0 ? node.columns : node.columns.slice(0, starred)).map(withoutAlias)
  const named = [...shared, ...distinct]
  const placeOf = (expr: ExpressionNode): number =>
    named.some((key) => sameExpression(key, expr))
      ? outputs.findIndex((output) => sameExpression(output, expr)) + 1
      : 0
  const placed = (expr: ExpressionNode): ExpressionNode => {
    const place = placeOf(expr)
    return place === 0 ? expr : { type: "literal", value: place }
  }
  const refusedIn = rollup ? engine : undefined
  const copies = new AggregateCopies(shared, refusedIn)
  const result: SelectNode = {
    ...node,
    columns: node.columns.map((c, i) =>
      placeOf(withoutAlias(c)) === i + 1 ? c : copies.visitExpression(c),
    ),
    groupBy: node.groupBy.map((item) =>
      item.type === "grouping"
        ? { ...item, sets: item.sets.map((set) => set.map(placed)) }
        : placed(item),
    ),
  }
  if (node.having) {
    result.having = new AggregateCopies([...shared, ...plain], refusedIn).visitExpression(
      node.having,
    )
  }
  if (node.windows) result.windows = node.windows.map((window) => copies.named(window))
  if (!node.setOp) {
    result.orderBy = node.orderBy.map((o) =>
      o.nulls === undefined && placeOf(o.expr) > 0
        ? { ...o, expr: placed(o.expr) }
        : { ...o, expr: copies.visitExpression(o.expr) },
    )
  }
  return result
}
