import { and } from "../ast/expression.ts"
import { createSelectNode } from "../ast/nodes.ts"
import type {
  ExpressionNode,
  JoinNode,
  SelectNode,
  SubqueryNode,
  TableRefNode,
} from "../ast/nodes.ts"
import { ASTWalker, mapPreserve } from "../ast/walker.ts"
import { RowScopeError } from "../errors.ts"

export type ScopeAction = "read" | "update" | "delete"

/**
 * What a row-scoping plugin contributes: the predicate a table must satisfy
 * in a given position. Everything about *where* that predicate goes — WHERE,
 * a join's ON, or a derived table — is decided here, once, for every plugin.
 */
export interface RowScope {
  readonly plugin: string
  /** Idempotency bit set on the derived table's inner SELECT. */
  readonly flag: number
  /**
   * The predicate for `table`, qualified with `qualifier` when one is given.
   * `undefined` means the table is not governed or nothing needs enforcing.
   */
  predicate(
    table: TableRefNode,
    qualifier: string | undefined,
    action: ScopeAction,
  ): ExpressionNode | undefined
}

export function sourceName(table: TableRefNode): string {
  return table.alias ?? table.name
}

class ColumnQualifier extends ASTWalker {
  constructor(private readonly table: string) {
    super()
  }
  override visitExpression(expr: ExpressionNode): ExpressionNode {
    if (expr.type === "column_ref" && expr.table === undefined) {
      return { ...expr, table: this.table }
    }
    return super.visitExpression(expr)
  }
  override visitSelect(node: SelectNode): SelectNode {
    return node
  }
}

/** Attach `table` to every unqualified column reference (subqueries are left alone). */
export function qualifyColumns(expr: ExpressionNode, table: string | undefined): ExpressionNode {
  return table === undefined ? expr : new ColumnQualifier(table).visitExpression(expr)
}

export function andInto(
  existing: ExpressionNode | undefined,
  extra: ExpressionNode,
): ExpressionNode {
  return existing ? and(existing, extra) : extra
}

/**
 * `(SELECT * FROM t WHERE <predicate>) AS <alias or name>` — the table as
 * row-level security would present it. Used wherever a predicate in ON or
 * WHERE is not exactly equivalent to filtering the table first.
 */
export function deriveTable(
  scope: RowScope,
  table: TableRefNode,
  action: ScopeAction,
): SubqueryNode | undefined {
  const bare: TableRefNode = { ...table, alias: undefined }
  const predicate = scope.predicate(bare, table.name, action)
  if (!predicate) return undefined
  const inner: SelectNode = {
    ...createSelectNode(),
    columns: [{ type: "star" }],
    from: bare,
    where: predicate,
    flags: scope.flag,
  }
  return { type: "subquery", query: inner, alias: sourceName(table) }
}

function preservesLeft(joins: readonly JoinNode[]): boolean {
  return joins.some((j) => j.joinType === "RIGHT" || j.joinType === "FULL")
}

/**
 * INNER and LEFT joins keep the predicate in ON, which is exactly "filter the
 * joined table first". RIGHT and FULL preserve the joined table, and CROSS has
 * no ON, so those take a derived table.
 */
export function scopeJoin(scope: RowScope, join: JoinNode, action: ScopeAction): JoinNode {
  const table = join.table
  if (table.type !== "table_ref") return join
  if (join.joinType === "INNER" || join.joinType === "LEFT") {
    const predicate = scope.predicate(table, sourceName(table), action)
    if (!predicate) return join
    return { ...join, on: andInto(join.on, predicate) }
  }
  const derived = deriveTable(scope, table, action)
  return derived ? { ...join, table: derived } : join
}

function scopeJoins(scope: RowScope, joins: JoinNode[], action: ScopeAction): JoinNode[] {
  return mapPreserve(joins, (j) => scopeJoin(scope, j, action))
}

export function scopeSelectSources(
  node: SelectNode,
  scope: RowScope,
): Pick<SelectNode, "from" | "joins" | "where"> {
  const sources = (node.from ? 1 : 0) + node.joins.length
  let from = node.from
  let where = node.where
  if (from && from.type === "table_ref") {
    if (preservesLeft(node.joins)) {
      from = deriveTable(scope, from, "read") ?? from
    } else {
      const predicate = scope.predicate(from, sources > 1 ? sourceName(from) : undefined, "read")
      if (predicate) where = andInto(where, predicate)
    }
  }
  return { from, joins: scopeJoins(scope, node.joins, "read"), where }
}

/**
 * UPDATE and DELETE: the target is filtered in WHERE with `targetAction`; the
 * extra table (UPDATE ... FROM / DELETE ... USING) and every joined table are
 * read, so they take the read predicate. Those two slots hold a bare table
 * name, so a later RIGHT or FULL join (which would make them null-extended)
 * cannot be expressed exactly and refuses.
 */
export function scopeDmlSources(args: {
  scope: RowScope
  target: TableRefNode
  extra: TableRefNode | undefined
  joins: JoinNode[]
  where: ExpressionNode | undefined
  targetAction: ScopeAction
}): { joins: JoinNode[]; where: ExpressionNode | undefined } {
  const { scope, target, extra, joins } = args
  const qualify = 1 + (extra ? 1 : 0) + joins.length > 1
  let where = args.where
  const targetPredicate = scope.predicate(
    target,
    qualify ? sourceName(target) : undefined,
    args.targetAction,
  )
  if (targetPredicate) where = andInto(where, targetPredicate)
  if (extra) {
    const predicate = scope.predicate(extra, sourceName(extra), "read")
    if (predicate) {
      if (preservesLeft(joins)) {
        throw new RowScopeError({
          plugin: scope.plugin,
          table: extra.name,
          reason:
            "it is followed by a RIGHT or FULL join, which cannot be filtered exactly in an UPDATE ... FROM / DELETE ... USING table",
        })
      }
      where = andInto(where, predicate)
    }
  }
  return { joins: scopeJoins(scope, joins, "read"), where }
}
