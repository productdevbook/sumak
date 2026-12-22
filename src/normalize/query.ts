import type {
  ASTNode,
  DeleteNode,
  ExpressionNode,
  InsertNode,
  JoinNode,
  MergeNode,
  SelectNode,
  SetOperation,
  UpdateNode,
} from "../ast/nodes.ts"
import { mapPreserve } from "../ast/walker.ts"
import { assertNever } from "../errors.ts"
import { DEFAULT_STEP, stepOf } from "./expression.ts"
import type { Step } from "./expression.ts"
import type { NormalizeOptions } from "./types.ts"

type MergeWhen = MergeNode["whens"][number]

/**
 * Normalize a full query AST node.
 *
 * Applies NbE normalization to all expression-bearing parts:
 * - WHERE clauses (SELECT, UPDATE, DELETE)
 * - HAVING clauses (SELECT)
 * - JOIN ON conditions
 * - ON CONFLICT WHERE (INSERT)
 * - conditions and values of MERGE
 *
 * Leaves non-expression parts (table refs, column lists, ORDER BY) unchanged, and returns the node
 * itself when nothing changed: EXPLAIN and callers compare with `===`.
 */
export function normalizeQuery(node: ASTNode, opts?: NormalizeOptions): ASTNode {
  return normalizeNode(node, opts === undefined ? DEFAULT_STEP : stepOf(opts))
}

function normalizeNode(node: ASTNode, step: Step): ASTNode {
  switch (node.type) {
    case "select":
      return normalizeSelect(node, step)
    case "update":
      return normalizeWrite(node, step)
    case "delete":
      return normalizeWrite(node, step)
    case "insert":
      return normalizeInsert(node, step)
    case "merge":
      return normalizeMerge(node, step)
    case "explain": {
      const inner = normalizeNode(node.statement, step) as typeof node.statement
      return inner === node.statement ? node : { ...node, statement: inner }
    }
    // Bare ExpressionNode: normalize directly.
    case "column_ref":
    case "literal":
    case "binary_op":
    case "unary_op":
    case "function_call":
    case "param":
    case "raw":
    case "subquery":
    case "between":
    case "in":
    case "is_null":
    case "is_json":
    case "case":
    case "cast":
    case "collate":
    case "exists":
    case "star":
    case "json_access":
    case "array_expr":
    case "window_function":
    case "aliased_expr":
    case "full_text_search":
    case "tuple":
    case "quantified":
    case "grouping":
    case "date_interval":
    case "json_from":
      return step(node as ExpressionNode)
    default:
      return assertNever(node, "normalizeQuery")
  }
}

/** `expr` in normal form; a condition that is TRUE is no condition. */
function condition(expr: ExpressionNode | undefined, step: Step): ExpressionNode | undefined {
  if (expr === undefined) return undefined
  const next = step(expr)
  return next.type === "literal" && next.value === true ? undefined : next
}

function normalizeJoins(joins: JoinNode[], step: Step): JoinNode[] {
  return mapPreserve(joins, (join) => {
    if (!join.on) return join
    const on = step(join.on)
    return on === join.on ? join : { ...join, on }
  })
}

function normalizeSelect(node: SelectNode, step: Step): SelectNode {
  const where = condition(node.where, step)
  const having = condition(node.having, step)
  const joins = normalizeJoins(node.joins, step)
  const setOp = node.setOp && normalizeSetOperation(node.setOp, step)
  const ctes = mapPreserve(node.ctes, (cte) => {
    const query = normalizeSelect(cte.query, step)
    return query === cte.query ? cte : { ...cte, query }
  })
  if (
    where === node.where &&
    having === node.having &&
    joins === node.joins &&
    setOp === node.setOp &&
    ctes === node.ctes
  ) {
    return node
  }
  return { ...node, where, having, joins, setOp, ctes }
}

function normalizeSetOperation(setOp: SetOperation, step: Step): SetOperation {
  const query = normalizeSelect(setOp.query, step)
  const left = setOp.left ? normalizeSetOperation(setOp.left, step) : undefined
  if (query === setOp.query && left === setOp.left) return setOp
  return left ? { ...setOp, query, left } : { ...setOp, query }
}

function normalizeWrite<N extends UpdateNode | DeleteNode>(node: N, step: Step): N {
  const where = condition(node.where, step)
  const joins = normalizeJoins(node.joins, step)
  return where === node.where && joins === node.joins ? node : { ...node, where, joins }
}

function normalizeInsert(node: InsertNode, step: Step): InsertNode {
  if (!node.onConflict?.where) return node
  const where = step(node.onConflict.where)
  if (where === node.onConflict.where) return node
  return { ...node, onConflict: { ...node.onConflict, where } }
}

function normalizeMerge(node: MergeNode, step: Step): MergeNode {
  const on = step(node.on)
  const whens = mapPreserve(node.whens, (when) => normalizeWhen(when, step))
  return on === node.on && whens === node.whens ? node : { ...node, on, whens }
}

function normalizeWhen(when: MergeWhen, step: Step): MergeWhen {
  const on = when.condition && step(when.condition)
  switch (when.type) {
    case "matched":
    case "not_matched_by_source": {
      const set =
        when.set &&
        mapPreserve(when.set, (s) => {
          const value = step(s.value)
          return value === s.value ? s : { ...s, value }
        })
      if (on === when.condition && set === when.set) return when
      return { ...when, condition: on, set }
    }
    case "not_matched": {
      const values = mapPreserve(when.values, step)
      if (on === when.condition && values === when.values) return when
      return { ...when, condition: on, values }
    }
    default:
      return assertNever(when, "normalizeMerge.when")
  }
}
