import { assertNever } from "../errors.ts"
import type {
  ASTNode,
  BinaryOpNode,
  CTENode,
  DeleteNode,
  ExpressionNode,
  ExplainNode,
  FunctionCallNode,
  InsertNode,
  JoinNode,
  MergeNode,
  NamedWindow,
  OrderByNode,
  SelectNode,
  SourceNode,
  SubqueryNode,
  TableFunctionNode,
  TableRefNode,
  UpdateNode,
} from "./nodes.ts"

const isLogical = (node: BinaryOpNode): boolean => node.op === "AND" || node.op === "OR"

/**
 * Base AST transformer — a single place where child traversal for every
 * node kind is defined.
 *
 * Every `visit*` method returns a (possibly) new node of the same kind.
 * Subclasses override the handful of methods they care about; the base
 * implementation descends into every child slot so a subclass that
 * overrides `visitSubquery` (say, to rewrite SELECTs inside `EXISTS`
 * and `IN (subquery)`) automatically reaches those positions through
 * MERGE `whens`, CTE `query`, UPDATE/DELETE joins, EXPLAIN `statement`,
 * window-function arguments, etc.
 *
 * **Identity preservation.** If every child of a node comes back as the
 * exact same reference (i.e. the subclass didn't replace anything in
 * that branch), the base methods return the original node object —
 * `Object.is(visited, node)` stays true. This is relied on by
 * normalizer no-op paths, tests that compare with `toBe`, and plugin
 * short-circuits that avoid reallocating unchanged subtrees.
 *
 * **Exhaustiveness.** `visitExpression` and `visitNode` both end in
 * `assertNever` — new variants added to `ExpressionNode` / `ASTNode`
 * fail at compile time here (and at runtime as a backstop), forcing
 * walker subclasses to be updated in lockstep.
 *
 * @internal
 */
export class ASTWalker {
  // ── Top-level ASTNode dispatcher ─────────────────────────────────

  visitNode(node: ASTNode): ASTNode {
    switch (node.type) {
      case "select":
        return this.visitSelect(node)
      case "insert":
        return this.visitInsert(node)
      case "update":
        return this.visitUpdate(node)
      case "delete":
        return this.visitDelete(node)
      case "merge":
        return this.visitMerge(node)
      case "explain":
        return this.visitExplain(node)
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
        return this.visitExpression(node)
      default:
        return assertNever(node, "ASTWalker.visitNode")
    }
  }

  /** `mapPreserve` without a function made for every list. */
  protected visitExpressions(list: ExpressionNode[]): ExpressionNode[] {
    let out: ExpressionNode[] | undefined
    for (let i = 0; i < list.length; i++) {
      const item = list[i]!
      const next = this.visitExpression(item)
      if (next !== item) (out ??= list.slice())[i] = next
    }
    return out ?? list
  }

  protected visitOrders(list: OrderByNode[]): OrderByNode[] {
    let out: OrderByNode[] | undefined
    for (let i = 0; i < list.length; i++) {
      const item = list[i]!
      const next = this.visitOrderBy(item)
      if (next !== item) (out ??= list.slice())[i] = next
    }
    return out ?? list
  }

  // ── Statement nodes ──────────────────────────────────────────────

  visitSelect(node: SelectNode): SelectNode {
    const distinctOn = node.distinctOn ? this.visitExpressions(node.distinctOn) : node.distinctOn
    const columns = this.visitExpressions(node.columns)
    const from = node.from ? this.visitSelectFrom(node.from) : node.from
    const joins =
      node.joins.length === 0 ? node.joins : mapPreserve(node.joins, (j) => this.visitJoin(j))
    const where = node.where ? this.visitExpression(node.where) : node.where
    const groupBy = this.visitExpressions(node.groupBy)
    const having = node.having ? this.visitExpression(node.having) : node.having
    const orderBy = this.visitOrders(node.orderBy)
    const limit = node.limit ? this.visitExpression(node.limit) : node.limit
    const offset = node.offset ? this.visitExpression(node.offset) : node.offset
    const ctes =
      node.ctes.length === 0 ? node.ctes : mapPreserve(node.ctes, (c) => this.visitCTE(c))
    const setOp = node.setOp ? this.visitSelectSetOp(node.setOp, node.setOp.query) : node.setOp
    const windows = node.windows
      ? mapPreserve(node.windows, (w) => this.visitNamedWindow(w))
      : node.windows

    if (
      distinctOn === node.distinctOn &&
      columns === node.columns &&
      from === node.from &&
      joins === node.joins &&
      where === node.where &&
      groupBy === node.groupBy &&
      having === node.having &&
      orderBy === node.orderBy &&
      limit === node.limit &&
      offset === node.offset &&
      ctes === node.ctes &&
      setOp === node.setOp &&
      windows === node.windows
    ) {
      return node
    }
    return {
      ...node,
      distinctOn,
      columns,
      from,
      joins,
      where,
      groupBy,
      having,
      orderBy,
      limit,
      offset,
      ctes,
      setOp,
      windows,
    }
  }

  /**
   * Walk a `WINDOW name AS (...)` entry. Identity-preserving so a
   * subclass that doesn't rewrite the inner expressions returns the
   * original `NamedWindow` reference and the parent SELECT's identity
   * check short-circuits.
   */
  protected visitNamedWindow(w: NamedWindow): NamedWindow {
    const partitionBy = this.visitExpressions(w.partitionBy)
    const orderBy = this.visitOrders(w.orderBy)
    if (partitionBy === w.partitionBy && orderBy === w.orderBy) return w
    return { ...w, partitionBy, orderBy }
  }

  protected visitSelectFrom(
    from: NonNullable<SelectNode["from"]>,
  ): NonNullable<SelectNode["from"]> {
    if (from.type === "graph_table") {
      const where = from.where ? this.visitExpression(from.where) : from.where
      return where === from.where ? from : { ...from, where }
    }
    return this.visitSource(from)
  }

  protected visitSource(source: SourceNode): SourceNode {
    if (source.type === "subquery") return this.visitSubquery(source)
    if (source.type === "values_clause") {
      // Walk the per-row expressions so plugins / normalizers see
      // them. Keep identity-preserving: if no element changed we
      // return the original node.
      const rows = mapPreserve(source.rows, (row) => this.visitExpressions(row))
      return rows === source.rows ? source : { ...source, rows }
    }
    if (source.type === "table_function") return this.visitTableFunction(source)
    return this.visitTemporal(source)
  }

  protected visitTableFunction(source: TableFunctionNode): TableFunctionNode {
    const args = this.visitExpressions(source.args)
    return args === source.args ? source : { ...source, args }
  }

  /**
   * A table reference can carry `FOR SYSTEM_TIME …` expressions, and those can
   * hold subqueries like any other expression.
   */
  protected visitTemporal(table: TableRefNode): TableRefNode {
    const temporal = table.temporal
    if (!temporal || temporal.kind === "all") return table
    if (temporal.kind === "as_of") {
      const timestamp = this.visitExpression(temporal.timestamp)
      return timestamp === temporal.timestamp
        ? table
        : { ...table, temporal: { ...temporal, timestamp } }
    }
    const start = this.visitExpression(temporal.start)
    const end = this.visitExpression(temporal.end)
    if (start === temporal.start && end === temporal.end) return table
    return { ...table, temporal: { ...temporal, start, end } }
  }

  protected visitSelectSetOp(
    setOp: NonNullable<SelectNode["setOp"]>,
    query: SelectNode,
  ): NonNullable<SelectNode["setOp"]> {
    const newQuery = this.visitSelect(query)
    const left = setOp.left ? this.visitSelectSetOp(setOp.left, setOp.left.query) : undefined
    if (newQuery === query && left === setOp.left) return setOp
    return left ? { ...setOp, query: newQuery, left } : { ...setOp, query: newQuery }
  }

  visitInsert(node: InsertNode): InsertNode {
    const ctes = mapPreserve(node.ctes, (c) => this.visitCTE(c))
    const source = node.source ? this.visitSelect(node.source) : node.source
    const values = mapPreserve(node.values, (row) => this.visitExpressions(row))
    const returning = this.visitExpressions(node.returning)
    const onConflict = node.onConflict
      ? this.visitInsertOnConflict(node.onConflict)
      : node.onConflict
    const onDuplicateKeyUpdate = node.onDuplicateKeyUpdate
      ? mapPreserve(node.onDuplicateKeyUpdate, (s) => {
          const value = this.visitExpression(s.value)
          return value === s.value ? s : { ...s, value }
        })
      : node.onDuplicateKeyUpdate

    if (
      ctes === node.ctes &&
      source === node.source &&
      values === node.values &&
      returning === node.returning &&
      onConflict === node.onConflict &&
      onDuplicateKeyUpdate === node.onDuplicateKeyUpdate
    ) {
      return node
    }
    return { ...node, ctes, source, values, returning, onConflict, onDuplicateKeyUpdate }
  }

  protected visitInsertOnConflict(
    onConflict: NonNullable<InsertNode["onConflict"]>,
  ): NonNullable<InsertNode["onConflict"]> {
    const action = onConflict.action
    let newAction = action
    if (typeof action !== "string") {
      const set = mapPreserve(action.set, (s) => {
        const value = this.visitExpression(s.value)
        return value === s.value ? s : { ...s, value }
      })
      newAction = set === action.set ? action : { set }
    }
    const where = onConflict.where ? this.visitExpression(onConflict.where) : onConflict.where
    const targetWhere = onConflict.targetWhere
      ? this.visitExpression(onConflict.targetWhere)
      : onConflict.targetWhere
    if (
      newAction === action &&
      where === onConflict.where &&
      targetWhere === onConflict.targetWhere
    ) {
      return onConflict
    }
    return {
      ...onConflict,
      action: newAction,
      where,
      ...(targetWhere === undefined ? {} : { targetWhere }),
    }
  }

  visitUpdate(node: UpdateNode): UpdateNode {
    const ctes = mapPreserve(node.ctes, (c) => this.visitCTE(c))
    const set = mapPreserve(node.set, (s) => {
      const value = this.visitExpression(s.value)
      return value === s.value ? s : { ...s, value }
    })
    const from = node.from ? this.visitSource(node.from) : node.from
    const joins = mapPreserve(node.joins, (j) => this.visitJoin(j))
    const where = node.where ? this.visitExpression(node.where) : node.where
    const returning = this.visitExpressions(node.returning)
    const orderBy = node.orderBy ? this.visitOrders(node.orderBy) : node.orderBy
    const limit = node.limit ? this.visitExpression(node.limit) : node.limit

    if (
      ctes === node.ctes &&
      set === node.set &&
      from === node.from &&
      joins === node.joins &&
      where === node.where &&
      returning === node.returning &&
      orderBy === node.orderBy &&
      limit === node.limit
    ) {
      return node
    }
    return { ...node, ctes, set, from, joins, where, returning, orderBy, limit }
  }

  visitDelete(node: DeleteNode): DeleteNode {
    const ctes = mapPreserve(node.ctes, (c) => this.visitCTE(c))
    const using = node.using ? this.visitSource(node.using) : node.using
    const joins = mapPreserve(node.joins, (j) => this.visitJoin(j))
    const where = node.where ? this.visitExpression(node.where) : node.where
    const returning = this.visitExpressions(node.returning)
    const orderBy = node.orderBy ? this.visitOrders(node.orderBy) : node.orderBy
    const limit = node.limit ? this.visitExpression(node.limit) : node.limit

    if (
      ctes === node.ctes &&
      using === node.using &&
      joins === node.joins &&
      where === node.where &&
      returning === node.returning &&
      orderBy === node.orderBy &&
      limit === node.limit
    ) {
      return node
    }
    return { ...node, ctes, using, joins, where, returning, orderBy, limit }
  }

  visitMerge(node: MergeNode): MergeNode {
    const ctes = mapPreserve(node.ctes, (c) => this.visitCTE(c))
    const source = node.source.type === "subquery" ? this.visitSubquery(node.source) : node.source
    const on = this.visitExpression(node.on)
    const whens = mapPreserve(node.whens, (w) => {
      if (w.type === "matched" || w.type === "not_matched_by_source") {
        // Both target-side branches share the same shape (condition + set).
        const condition = w.condition ? this.visitExpression(w.condition) : w.condition
        const set = w.set
          ? mapPreserve(w.set, (s) => {
              const value = this.visitExpression(s.value)
              return value === s.value ? s : { ...s, value }
            })
          : w.set
        if (condition === w.condition && set === w.set) return w
        return { ...w, condition, set }
      }
      if (w.type === "not_matched") {
        const condition = w.condition ? this.visitExpression(w.condition) : w.condition
        const values = this.visitExpressions(w.values)
        if (condition === w.condition && values === w.values) return w
        return { ...w, condition, values }
      }
      return assertNever(w, "ASTWalker.visitMerge.when")
    })
    const returning = this.visitExpressions(node.returning)

    if (
      ctes === node.ctes &&
      source === node.source &&
      on === node.on &&
      whens === node.whens &&
      returning === node.returning
    ) {
      return node
    }
    return { ...node, ctes, source, on, whens, returning }
  }

  visitExplain(node: ExplainNode): ExplainNode {
    const statement = this.visitNode(node.statement) as typeof node.statement
    return statement === node.statement ? node : { ...node, statement }
  }

  // ── Auxiliary nodes ──────────────────────────────────────────────

  visitCTE(cte: CTENode): CTENode {
    const query = this.visitSelect(cte.query)
    return query === cte.query ? cte : { ...cte, query }
  }

  visitJoin(join: JoinNode): JoinNode {
    const table = this.visitSource(join.table)
    const on = join.on ? this.visitExpression(join.on) : join.on
    if (table === join.table && on === join.on) return join
    return { ...join, table, on }
  }

  visitOrderBy(order: OrderByNode): OrderByNode {
    const expr = this.visitExpression(order.expr)
    return expr === order.expr ? order : { ...order, expr }
  }

  visitSubquery(sub: SubqueryNode): SubqueryNode {
    const query = this.visitSelect(sub.query)
    return query === sub.query ? sub : { ...sub, query }
  }

  /** Override hook — default: unchanged. Subclasses may rename, schema-prefix, etc. */
  visitTableRef(table: TableRefNode): TableRefNode {
    return table
  }

  /** AND and OR links are visited in a loop: `visitExpression` sees their operands, not the links. */
  #visitChain(chain: BinaryOpNode): BinaryOpNode {
    const links: BinaryOpNode[] = []
    let first: ExpressionNode = chain
    while (first.type === "binary_op" && isLogical(first)) {
      links.push(first)
      first = first.left
    }
    let left = this.visitExpression(first)
    for (let i = links.length - 1; i >= 0; i--) {
      const link = links[i]
      const right = this.visitExpression(link.right)
      left = left === link.left && right === link.right ? link : { ...link, left, right }
    }
    return left as BinaryOpNode
  }

  // ── Expression dispatcher ────────────────────────────────────────

  visitExpression(expr: ExpressionNode): ExpressionNode {
    switch (expr.type) {
      case "column_ref":
      case "literal":
      case "param":
      case "star":
        return expr
      case "raw": {
        if (expr.exprs === undefined) return expr
        const exprs = this.visitExpressions(expr.exprs)
        return exprs === expr.exprs ? expr : { ...expr, exprs }
      }
      case "binary_op": {
        if (isLogical(expr)) return this.#visitChain(expr)
        const left = this.visitExpression(expr.left)
        const right = this.visitExpression(expr.right)
        if (left === expr.left && right === expr.right) return expr
        return { ...expr, left, right }
      }
      case "unary_op": {
        const operand = this.visitExpression(expr.operand)
        return operand === expr.operand ? expr : { ...expr, operand }
      }
      case "function_call": {
        const args = this.visitExpressions(expr.args)
        const filter = expr.filter ? this.visitExpression(expr.filter) : expr.filter
        const orderBy = expr.orderBy ? this.visitOrders(expr.orderBy) : expr.orderBy
        const withinGroup = expr.withinGroup ? this.visitOrders(expr.withinGroup) : expr.withinGroup
        if (
          args === expr.args &&
          filter === expr.filter &&
          orderBy === expr.orderBy &&
          withinGroup === expr.withinGroup
        ) {
          return expr
        }
        return { ...expr, args, filter, orderBy, withinGroup }
      }
      case "subquery":
        return this.visitSubquery(expr)
      case "between": {
        const e = this.visitExpression(expr.expr)
        const low = this.visitExpression(expr.low)
        const high = this.visitExpression(expr.high)
        if (e === expr.expr && low === expr.low && high === expr.high) return expr
        return { ...expr, expr: e, low, high }
      }
      case "in": {
        const e = this.visitExpression(expr.expr)
        const values = Array.isArray(expr.values)
          ? this.visitExpressions(expr.values)
          : this.visitSelect(expr.values)
        if (e === expr.expr && values === expr.values) return expr
        return { ...expr, expr: e, values }
      }
      case "is_null": {
        const e = this.visitExpression(expr.expr)
        return e === expr.expr ? expr : { ...expr, expr: e }
      }
      case "is_json": {
        const e = this.visitExpression(expr.expr)
        return e === expr.expr ? expr : { ...expr, expr: e }
      }
      case "case": {
        const operand = expr.operand ? this.visitExpression(expr.operand) : expr.operand
        const whens = mapPreserve(expr.whens, (w) => {
          const condition = this.visitExpression(w.condition)
          const result = this.visitExpression(w.result)
          if (condition === w.condition && result === w.result) return w
          return { condition, result }
        })
        const else_ = expr.else_ ? this.visitExpression(expr.else_) : expr.else_
        if (operand === expr.operand && whens === expr.whens && else_ === expr.else_) return expr
        return { ...expr, operand, whens, else_ }
      }
      case "cast":
      case "collate": {
        const e = this.visitExpression(expr.expr)
        return e === expr.expr ? expr : { ...expr, expr: e }
      }
      case "json_from":
      case "exists": {
        const query = this.visitSelect(expr.query)
        return query === expr.query ? expr : { ...expr, query }
      }
      case "json_access": {
        const e = this.visitExpression(expr.expr)
        return e === expr.expr ? expr : { ...expr, expr: e }
      }
      case "array_expr": {
        const elements = this.visitExpressions(expr.elements)
        return elements === expr.elements ? expr : { ...expr, elements }
      }
      case "window_function": {
        const fn = this.visitExpression(expr.fn) as FunctionCallNode
        const partitionBy = this.visitExpressions(expr.partitionBy)
        const orderBy = this.visitOrders(expr.orderBy)
        if (fn === expr.fn && partitionBy === expr.partitionBy && orderBy === expr.orderBy)
          return expr
        return { ...expr, fn, partitionBy, orderBy }
      }
      case "aliased_expr": {
        const e = this.visitExpression(expr.expr)
        return e === expr.expr ? expr : { ...expr, expr: e }
      }
      case "full_text_search": {
        const columns = this.visitExpressions(expr.columns)
        const query = this.visitExpression(expr.query)
        if (columns === expr.columns && query === expr.query) return expr
        return { ...expr, columns, query }
      }
      case "tuple": {
        const elements = this.visitExpressions(expr.elements)
        return elements === expr.elements ? expr : { ...expr, elements }
      }
      case "quantified": {
        // Operand is one of: subquery, array_expr, param, raw. Walk
        // through `visitExpression` so inner column refs / params /
        // subqueries pass through the same transforms the rest of the
        // tree sees.
        const operand = this.visitExpression(expr.operand) as typeof expr.operand
        return operand === expr.operand ? expr : { ...expr, operand }
      }
      case "grouping": {
        const sets = mapPreserve(expr.sets, (set) => this.visitExpressions(set))
        return sets === expr.sets ? expr : { ...expr, sets }
      }
      case "date_interval": {
        // Only the `expr` field carries an ExpressionNode child;
        // `amount` and `unit` are scalars and don't need walking.
        const inner = this.visitExpression(expr.expr)
        return inner === expr.expr ? expr : { ...expr, expr: inner }
      }
      default:
        return assertNever(expr, "ASTWalker.visitExpression")
    }
  }
}

/** A walker that keeps the CTEs in scope and visits the query of each one with those it can see. */
export class CteWalker<Ctes> extends ASTWalker {
  protected ctes: Ctes
  protected readonly visible = new WeakMap<CTENode, Ctes>()

  constructor(ctes: Ctes) {
    super()
    this.ctes = ctes
  }

  override visitCTE(cte: CTENode): CTENode {
    const outer = this.ctes
    this.ctes = this.visible.get(cte) ?? outer
    try {
      return super.visitCTE(cte)
    } finally {
      this.ctes = outer
    }
  }
}

/**
 * `Array.prototype.map` variant that returns the original array when every
 * element comes back unchanged. Keeps identity stable down the walker so
 * parents can short-circuit on no-op children.
 *
 * @internal
 */
export function mapPreserve<T>(arr: T[], fn: (t: T) => T): T[] {
  let out: T[] | undefined
  for (let i = 0; i < arr.length; i++) {
    const next = fn(arr[i])
    if (next === arr[i]) continue
    out ??= arr.slice()
    out[i] = next
  }
  return out ?? arr
}
