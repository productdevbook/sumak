import { and, col } from "../ast/expression.ts"
import { createSelectNode, tableRef } from "../ast/nodes.ts"
import type {
  ASTNode,
  ExpressionNode,
  JoinNode,
  SelectNode,
  SourceNode,
  SubqueryNode,
  TableRefNode,
} from "../ast/nodes.ts"
import { ASTWalker, mapPreserve } from "../ast/walker.ts"
import { RowScopeError } from "../errors.ts"
import { tableKey } from "./table-key.ts"
import type { TableKeys } from "./table-key.ts"
import type { PluginViews, SumakPlugin } from "./types.ts"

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
   * `own` is true for the statement's own table (SELECT's FROM, the target of
   * an UPDATE or DELETE) and false for every other position.
   * `undefined` means the table is not governed or nothing needs enforcing.
   */
  predicate(
    table: TableRefNode,
    qualifier: string | undefined,
    action: ScopeAction,
    own: boolean,
  ): ExpressionNode | undefined
}

export type SearchTables = Parameters<NonNullable<SumakPlugin["forSearchTables"]>>[0]

/**
 * The scope, which also covers the FTS5 tables that index a governed table:
 * `rowid IN (SELECT <key> FROM <content> WHERE <predicate>)`.
 *
 * @internal
 */
export function withSearchTables(
  scope: RowScope,
  search: SearchTables | undefined,
  keyOf: (table: TableRefNode) => string,
): RowScope {
  if (search === undefined) return scope
  return {
    ...scope,
    predicate(table, qualifier, action, own) {
      const direct = scope.predicate(table, qualifier, action, own)
      if (direct) return direct
      const key = keyOf(table)
      const index = Object.hasOwn(search, key) ? search[key] : undefined
      if (index === undefined) return undefined
      const content = tableRef(index.content)
      const where = scope.predicate(content, content.name, action, own)
      if (!where) return undefined
      const rows: SelectNode = {
        ...createSelectNode(),
        columns: [col(index.contentRowid, content.name)],
        from: content,
        where,
        flags: scope.flag,
      }
      return { type: "in", expr: col("rowid", qualifier), values: rows, negated: false }
    },
  }
}

/**
 * The FTS5 tables that return rows of a table `listed` holds.
 *
 * @internal
 */
export function searchTablesOver(
  search: SearchTables | undefined,
  listed: (key: string) => boolean,
): string[] {
  return Object.entries(search ?? {}).flatMap(([key, { content }]) =>
    listed(content) ? [key] : [],
  )
}

/** @internal */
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

/**
 * Attach `table` to every unqualified column reference (subqueries are left alone).
 *
 * @internal
 */
export function qualifyColumns(expr: ExpressionNode, table: string | undefined): ExpressionNode {
  return table === undefined ? expr : new ColumnQualifier(table).visitExpression(expr)
}

/**
 * `c = c`: the assignment changes nothing.
 *
 * @internal
 */
export function keepsItself(set: { column: string; value: ExpressionNode }): boolean {
  const { column, value } = set
  return value.type === "column_ref" && value.table === undefined && value.column === column
}

/** @internal */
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
 *
 * @internal
 */
export function deriveTable(
  scope: RowScope,
  table: TableRefNode,
  action: ScopeAction,
  own = false,
): SubqueryNode | undefined {
  const bare: TableRefNode = { ...table, alias: undefined }
  const predicate = scope.predicate(bare, table.name, action, own)
  if (!predicate) return undefined
  const inner: SelectNode = {
    ...createSelectNode(),
    columns: [{ type: "star" }],
    from: bare,
    where: predicate,
    flags: scope.flag,
  }
  const derived: SubqueryNode = { type: "subquery", query: inner, alias: sourceName(table) }
  derivedFrom.set(derived, table)
  return derived
}

const derivedFrom = new WeakMap<object, TableRefNode>()

/**
 * The table a source reads, also when a plugin that ran earlier replaced it with a derived table.
 *
 * @internal
 */
export function sourceTable(source: SelectNode["from"]): TableRefNode | undefined {
  if (source === undefined) return undefined
  return source.type === "table_ref" ? source : derivedFrom.get(source)
}

function preservesLeft(joins: readonly JoinNode[]): boolean {
  return joins.some((j) => j.joinType === "RIGHT" || j.joinType === "FULL")
}

/**
 * INNER and LEFT joins keep the predicate in ON, which is exactly "filter the
 * joined table first". RIGHT and FULL preserve the joined table, and CROSS has
 * no ON, so those take a derived table.
 *
 * @internal
 */
export function scopeJoin(scope: RowScope, join: JoinNode, action: ScopeAction): JoinNode {
  const table = join.table
  if (table.type !== "table_ref") return join
  if (join.joinType === "INNER" || join.joinType === "LEFT") {
    const predicate = scope.predicate(table, sourceName(table), action, false)
    if (!predicate) return join
    return { ...join, on: andInto(join.on, predicate) }
  }
  const derived = deriveTable(scope, table, action)
  return derived ? { ...join, table: derived } : join
}

function scopeJoins(scope: RowScope, joins: JoinNode[], action: ScopeAction): JoinNode[] {
  return mapPreserve(joins, (j) => scopeJoin(scope, j, action))
}

/** @internal */
export function scopeSelectSources(
  node: SelectNode,
  scope: RowScope,
): Pick<SelectNode, "from" | "joins" | "where"> {
  const sources = (node.from ? 1 : 0) + node.joins.length
  let from = node.from
  let where = node.where
  if (from && from.type === "table_ref") {
    if (preservesLeft(node.joins)) {
      from = deriveTable(scope, from, "read", true) ?? from
    } else {
      const qualifier = sources > 1 ? sourceName(from) : undefined
      const predicate = scope.predicate(from, qualifier, "read", true)
      if (predicate) where = andInto(where, predicate)
    }
  }
  return { from, joins: scopeJoins(scope, node.joins, "read"), where }
}

/**
 * UPDATE and DELETE: the target is filtered in WHERE with `targetAction`; the
 * extra source (UPDATE ... FROM / DELETE ... USING) and every joined table are
 * read, so they take the read predicate. A further source is a CROSS join, whose
 * predicate also goes to WHERE. The extra slot holds a bare table name, so a
 * later RIGHT or FULL join (which would make it null-extended) cannot be
 * expressed exactly and refuses. A subquery source is scoped as its own SELECT.
 *
 * @internal
 */
export function scopeDmlSources(args: {
  scope: RowScope
  target: TableRefNode
  extra: SourceNode | undefined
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
    true,
  )
  if (targetPredicate) where = andInto(where, targetPredicate)
  const nullable = preservesLeft(joins)
  if (extra?.type === "table_ref") {
    const predicate = scope.predicate(extra, sourceName(extra), "read", false)
    if (predicate) {
      if (nullable) {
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
  const scoped = mapPreserve(joins, (join) => {
    if (join.joinType !== "CROSS" || join.table.type !== "table_ref" || nullable) {
      return scopeJoin(scope, join, "read")
    }
    const predicate = scope.predicate(join.table, sourceName(join.table), "read", false)
    if (predicate) where = andInto(where, predicate)
    return join
  })
  return { joins: scoped, where }
}

function referencedTables(node: unknown, keys: TableKeys, into: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) referencedTables(item, keys, into)
    return
  }
  if (typeof node !== "object" || node === null) return
  const record = node as Record<string, unknown>
  if (record.type === "table_ref" && typeof record.name === "string") {
    into.add(tableKey(record as unknown as TableRefNode, keys))
  }
  for (const value of Object.values(record)) referencedTables(value, keys, into)
}

function directSources(node: ASTNode): TableRefNode[] {
  const refs: (TableRefNode | { type: string } | undefined)[] = []
  const joinTables = (joins: readonly JoinNode[]) => joins.map((j) => j.table)
  switch (node.type) {
    case "select":
      refs.push(node.from, ...joinTables(node.joins))
      break
    case "update":
      refs.push(node.table, node.from, ...joinTables(node.joins))
      break
    case "delete":
      refs.push(node.table, node.using, ...joinTables(node.joins))
      break
    case "merge":
      refs.push(node.target, node.source)
      break
    default:
      break
  }
  return refs.filter((r): r is TableRefNode => r?.type === "table_ref")
}

/**
 * A view is read from the database, not through the plugin, so a view over a scoped table returns
 * every row of it. Returns the check a plugin runs on each node: a source that is such a view
 * throws unless the view is itself scoped (listed) or accepted by name.
 *
 * @internal
 */
export function viewGuard(args: {
  plugin: string
  option: string
  scoped: (name: string) => boolean
  scopedNames: readonly string[]
  accepted: readonly string[]
  views: PluginViews
  keys: TableKeys
}): (node: ASTNode) => void {
  const { plugin, option, views, keys } = args
  const accepted = new Set(args.accepted)
  const memo = new Map<string, boolean>()

  const leaks = (name: string, path: ReadonlySet<string>): boolean => {
    const known = memo.get(name)
    if (known !== undefined) return known
    const view = Object.hasOwn(views, name) ? views[name] : undefined
    if (view === undefined || path.has(name)) return false
    let result: boolean
    if (view.asSelect === undefined) {
      result = args.scopedNames.length > 0
    } else {
      const refs = new Set<string>()
      referencedTables(view.asSelect, keys, refs)
      const next = new Set(path).add(name)
      result = [...refs].some((r) => args.scoped(r) || leaks(r, next))
    }
    memo.set(name, result)
    return result
  }

  return (node) => {
    for (const ref of directSources(node)) {
      const name = tableKey(ref, keys)
      if (!Object.hasOwn(views, name) || args.scoped(name) || accepted.has(name)) continue
      if (leaks(name, new Set())) {
        throw new RowScopeError({
          plugin,
          table: name,
          reason: `it is a view over a table this plugin scopes, so it returns every row of it; list the view in ${option} (it needs the scoping column) or name it in unscopedViews to accept it`,
        })
      }
    }
  }
}
