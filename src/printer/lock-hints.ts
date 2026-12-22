import type {
  ExpressionNode,
  FunctionCallNode,
  LockClause,
  SelectNode,
  TableRefNode,
} from "../ast/nodes.ts"
import { ASTWalker } from "../ast/walker.ts"
import { FOR_NO_KEY_UPDATE } from "../dialect/feature-defs.ts"
import { enginesOf, unsupportedDef, unsupportedForm } from "../dialect/features.ts"
import type { DialectLike } from "../dialect/types.ts"
import type { Engine } from "../dialect/version.ts"
import { InvalidQueryError } from "../errors.ts"
import { AGGREGATE_FUNCTIONS } from "./function-tables.ts"

export interface LockHints {
  readonly hints: readonly string[]
  readonly tables: ReadonlySet<TableRefNode>
}

class GroupedCalls extends ASTWalker {
  found: "an aggregate" | "a window" | undefined

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    if (expr.type === "window_function") {
      this.found = "a window"
      return expr
    }
    if (expr.type === "function_call" && isAggregate(expr)) this.found = "an aggregate"
    return super.visitExpression(expr)
  }

  override visitSelect(node: SelectNode): SelectNode {
    return node
  }
}

function isAggregate(call: FunctionCallNode): boolean {
  return (
    AGGREGATE_FUNCTIONS.has(call.name.toUpperCase()) ||
    call.filter !== undefined ||
    call.withinGroup !== undefined
  )
}

/**
 * The table hints that take the locks of `FOR UPDATE` / `FOR SHARE` on SQL Server, and the tables
 * that carry them. A hint locks what the plan reads, so a statement whose rows are not rows of its
 * base tables throws; PostgreSQL refuses most of those too. `share` is not HOLDLOCK, which also
 * blocks inserts.
 *
 * @internal
 */
export function lockHints(
  node: SelectNode,
  lock: LockClause,
  ctes: ReadonlySet<string>,
  dialect: DialectLike,
): LockHints {
  if (lock.mode !== "UPDATE" && lock.mode !== "SHARE") {
    throw unsupportedDef(dialect, FOR_NO_KEY_UPDATE)
  }
  const refuse = (what: string, runsOn: readonly Engine[] = []): never => {
    throw unsupportedForm(dialect, `FOR ${lock.mode} ${what}`, runsOn)
  }
  if (node.setOp) refuse("with a set operation")
  if (node.distinct || node.distinctOn) refuse("with DISTINCT", enginesOf(["mysql"]))
  if (node.groupBy.length > 0 || node.having)
    refuse("with GROUP BY or HAVING", enginesOf(["mysql"]))
  const calls = new GroupedCalls()
  for (const column of node.columns) calls.visitExpression(column)
  for (const term of node.orderBy) calls.visitExpression(term.expr)
  if (calls.found) refuse(`with ${calls.found} function`)

  const nullable = nullableSources(node)
  const named = lock.of && lock.of.length > 0 ? new Set(lock.of) : undefined
  const tables = new Set<TableRefNode>()
  for (const source of [node.from, ...node.joins.map((j) => j.table)]) {
    if (source === undefined) continue
    const name = (source.type === "table_ref" ? (source.alias ?? source.name) : source.alias) ?? ""
    if (named && !named.delete(name)) continue
    if (source.type !== "table_ref" || (source.schema === undefined && ctes.has(source.name))) {
      return refuse(
        `on "${name}", which is not a table of the database but a subquery, a CTE, VALUES or a table function (name the tables to lock in \`of\`)`,
      )
    }
    if (nullable.has(source)) {
      refuse(
        `on "${name}", the side of an outer join that may have no row (name the other tables in \`of\`)`,
        enginesOf(["mysql"]),
      )
    }
    tables.add(source)
  }
  if (named && named.size > 0) {
    throw new InvalidQueryError(
      `.lock({ of }) names "${[...named].join('", "')}", which this query does not read.`,
    )
  }
  const hints = [lock.mode === "UPDATE" ? "UPDLOCK" : "REPEATABLEREAD", "ROWLOCK"]
  if (lock.skipLocked) hints.push("READPAST")
  if (lock.noWait) hints.push("NOWAIT")
  return { hints, tables }
}

function nullableSources(node: SelectNode): ReadonlySet<object> {
  const nullable = new Set<object>()
  const before: object[] = node.from ? [node.from] : []
  for (const join of node.joins) {
    if (join.joinType === "RIGHT" || join.joinType === "FULL")
      for (const s of before) nullable.add(s)
    if (join.joinType === "LEFT" || join.joinType === "FULL") nullable.add(join.table)
    before.push(join.table)
  }
  return nullable
}
