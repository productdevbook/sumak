import { and, col, eq, param } from "../ast/expression.ts"
import type {
  ASTNode,
  DeleteNode,
  ExpressionNode,
  InsertNode,
  MergeNode,
  MergeWhenNotMatched,
  OnConflictNode,
  SelectNode,
  UpdateNode,
} from "../ast/nodes.ts"
import { createSelectNode, QueryFlags } from "../ast/nodes.ts"
import { CrossTenantJoinError, RowScopeError } from "../errors.ts"
import {
  deriveTable,
  scopeDmlSources,
  scopeSelectSources,
  sourceName,
  viewGuard,
} from "./row-scope.ts"
import type { RowScope } from "./row-scope.ts"
import type { PluginTargets, PluginViews, SumakPlugin } from "./types.ts"

export interface MultiTenantConfig {
  tables: string[]
  column?: string
  tenantId: unknown | (() => unknown)
  /**
   * Strict mode (default: false). When true, a SELECT that combines a
   * tenant-aware table with a table outside the `tables` allow-list
   * (FROM or JOIN, either side) throws {@link CrossTenantJoinError} at
   * compile time unless the query opts out via `.crossTenant({ reason })`.
   * The opt-out skips only the throw; listed tables stay filtered.
   *
   * Listed tables are filtered either way; an unlisted table in the same
   * SELECT is left alone in non-strict mode — adequate only when it is
   * tenant-partitioned some other way (RLS, global reference data).
   */
  strict?: boolean
  /**
   * Views over a listed table return every tenant's rows, so using one throws
   * {@link RowScopeError}. List a view in `tables` to filter it like a table (it needs the
   * tenant column), or name it here to accept it.
   */
  unscopedViews?: string[]
}

function sameTenant(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  return a instanceof Date && b instanceof Date && a.getTime() === b.getTime()
}

/**
 * Plugin that auto-injects tenant_id filtering on all queries for configured tables.
 *
 * A configured table is filtered in every position it can occur in, or
 * compilation throws:
 *
 * - SELECT: FROM and every JOIN, independently. A predicate in ON or WHERE that
 *   is not exactly "filter the table first" (RIGHT/FULL joins, CROSS joins,
 *   a FROM that a later RIGHT/FULL join preserves) uses a derived table
 *   `(SELECT * FROM t WHERE t.tenant_id = ?) AS t` instead.
 * - UPDATE ... FROM / joins and DELETE ... USING / joins: the target and every
 *   other listed table.
 * - INSERT: adds the tenant column (also to INSERT ... SELECT and DEFAULT
 *   VALUES). A value written to the tenant column anywhere (INSERT, UPDATE SET,
 *   DO UPDATE SET, MERGE) must be the current tenant id, or a
 *   {@link RowScopeError} is thrown. Upserts only update the tenant's own rows;
 *   `INSERT OR REPLACE` is refused.
 * - MERGE: a listed source is filtered before matching; the target predicate
 *   stays in ON and also guards WHEN NOT MATCHED BY SOURCE.
 *
 * `tenantId` accepts a value OR a function that returns the value per-query.
 * Use a function for per-request tenant resolution (JWT, session, etc.):
 *
 * ```ts
 * new MultiTenantPlugin({
 *   tables: ["users", "posts"],
 *   tenantId: () => getCurrentTenantId(),
 * })
 * ```
 */
export class MultiTenantPlugin implements SumakPlugin {
  readonly name = "multi-tenant"
  private tables: ReadonlySet<string>
  private column: string
  private getTenantId: () => unknown
  private strict: boolean
  readonly targets: PluginTargets

  private readonly config: MultiTenantConfig
  private readonly guard: ((node: ASTNode) => void) | undefined

  constructor(config: MultiTenantConfig, views?: PluginViews) {
    if (!Array.isArray(config.tables) || config.tables.length === 0) {
      throw new TypeError(
        "multiTenant: `tables` must list at least one table — without it no query is filtered.",
      )
    }
    this.config = config
    this.tables = new Set(config.tables)
    this.guard =
      views &&
      viewGuard({
        plugin: "multiTenant",
        option: "`tables`",
        scoped: (name) => this.tables.has(name),
        scopedNames: config.tables,
        accepted: config.unscopedViews ?? [],
        views,
      })
    this.targets = {
      tables: [...config.tables],
      views: [...(config.unscopedViews ?? [])],
      columns:
        config.column === undefined
          ? []
          : config.tables.map((table) => ({ table, column: config.column! })),
    }
    this.column = config.column ?? "tenant_id"
    this.getTenantId =
      typeof config.tenantId === "function"
        ? (config.tenantId as () => unknown)
        : () => config.tenantId
    this.strict = config.strict ?? false
  }

  forViews(views: PluginViews): SumakPlugin {
    return new MultiTenantPlugin(this.config, views)
  }

  transformNode(node: ASTNode): ASTNode {
    this.guard?.(node)
    switch (node.type) {
      case "select":
        return this.transformSelect(node)
      case "update":
        return this.transformUpdate(node)
      case "delete":
        return this.transformDelete(node)
      case "insert":
        return this.transformInsert(node)
      case "merge":
        return this.transformMerge(node)
      default:
        return node
    }
  }

  private isTargetTable(tableName: string): boolean {
    return this.tables.has(tableName)
  }

  private readonly scope: RowScope = {
    plugin: "multiTenant",
    flag: QueryFlags.MultiTenantApplied,
    predicate: (table, qualifier) =>
      this.isTargetTable(table.name) ? this.tenantCondition(qualifier) : undefined,
  }

  /**
   * Build the `<qualifier?>.tenant_id = ?` predicate. The qualifier is given
   * whenever more than one table is in scope — an unqualified `tenant_id`
   * would be ambiguous across them — and omitted for a single table so the
   * common case stays readable.
   */
  private tenantCondition(
    qualifier?: string,
    tenantId: unknown = this.getTenantId(),
  ): ExpressionNode {
    const ref: ExpressionNode = qualifier
      ? { type: "column_ref", table: qualifier, column: this.column }
      : col(this.column)
    return eq(ref, param(0, tenantId))
  }

  private isCurrentTenant(expr: ExpressionNode, tenantId: unknown): boolean {
    return (expr.type === "param" || expr.type === "literal") && sameTenant(expr.value, tenantId)
  }

  private refuse(table: string, reason: string): never {
    throw new RowScopeError({ plugin: "multiTenant", table, reason })
  }

  private assertWritesCurrentTenant(
    table: string,
    set: { column: string; value: ExpressionNode }[],
    tenantId: unknown,
  ): void {
    for (const s of set) {
      if (s.column === this.column && !this.isCurrentTenant(s.value, tenantId)) {
        this.refuse(
          table,
          `it writes ${this.column} with something other than the current tenant id`,
        )
      }
    }
  }

  private transformSelect(node: SelectNode): SelectNode {
    const flags = node.flags ?? 0
    if (flags & QueryFlags.MultiTenantApplied) return node
    if (this.strict && !(flags & QueryFlags.CrossTenantOptOut)) this.assertNoCrossTenantJoin(node)

    const scoped = scopeSelectSources(node, this.scope)
    if (scoped.from === node.from && scoped.joins === node.joins && scoped.where === node.where) {
      return node
    }
    return { ...node, ...scoped, flags: flags | QueryFlags.MultiTenantApplied }
  }

  private assertNoCrossTenantJoin(node: SelectNode): void {
    const names: string[] = []
    if (node.from?.type === "table_ref") names.push(node.from.name)
    for (const j of node.joins) if (j.table.type === "table_ref") names.push(j.table.name)
    const listed = names.find((n) => this.isTargetTable(n))
    const unlisted = names.find((n) => !this.isTargetTable(n))
    if (listed !== undefined && unlisted !== undefined) {
      throw new CrossTenantJoinError({ table: listed, joinedTable: unlisted })
    }
  }

  private transformUpdate(node: UpdateNode): UpdateNode {
    const flags = node.flags ?? 0
    if (flags & QueryFlags.MultiTenantApplied) return node
    if (this.isTargetTable(node.table.name)) {
      this.assertWritesCurrentTenant(node.table.name, node.set, this.getTenantId())
    }
    const scoped = scopeDmlSources({
      scope: this.scope,
      target: node.table,
      extra: node.from,
      joins: node.joins,
      where: node.where,
      targetAction: "update",
    })
    if (scoped.joins === node.joins && scoped.where === node.where) return node
    return { ...node, ...scoped, flags: flags | QueryFlags.MultiTenantApplied }
  }

  private transformDelete(node: DeleteNode): DeleteNode {
    const flags = node.flags ?? 0
    if (flags & QueryFlags.MultiTenantApplied) return node
    const scoped = scopeDmlSources({
      scope: this.scope,
      target: node.table,
      extra: node.using,
      joins: node.joins,
      where: node.where,
      targetAction: "delete",
    })
    if (scoped.joins === node.joins && scoped.where === node.where) return node
    return { ...node, ...scoped, flags: flags | QueryFlags.MultiTenantApplied }
  }

  private transformInsert(node: InsertNode): InsertNode {
    const flags = node.flags ?? 0
    if (flags & QueryFlags.MultiTenantApplied) return node
    const table = node.table.name
    if (!this.isTargetTable(table)) return node
    if (node.insertMode === "INSERT OR REPLACE") {
      this.refuse(table, "INSERT OR REPLACE deletes the conflicting row whichever tenant owns it")
    }

    const tenantId = this.getTenantId()
    const tenantParam = (): ExpressionNode => param(0, tenantId)
    let columns = node.columns
    let values = node.values
    let source = node.source
    let defaultValues = node.defaultValues
    const at = columns.indexOf(this.column)

    if (defaultValues) {
      columns = [this.column]
      values = [[tenantParam()]]
      defaultValues = false
    } else if (source) {
      source = this.projectTenant(table, source, columns, at, tenantId)
      if (at === -1) columns = [...columns, this.column]
    } else {
      if (columns.length === 0 && values.length > 0) {
        this.refuse(table, "INSERT without a column list cannot be given a tenant column")
      }
      if (at === -1) {
        columns = [...columns, this.column]
        values = values.map((row) => [...row, tenantParam()])
      } else {
        for (const row of values) {
          if (!this.isCurrentTenant(row[at]!, tenantId)) {
            this.refuse(
              table,
              `it writes ${this.column} with something other than the current tenant id`,
            )
          }
        }
      }
    }

    const qualifier = sourceName(node.table)
    const onConflict = node.onConflict
      ? this.scopeConflict(table, node.onConflict, qualifier, tenantId)
      : node.onConflict
    const onDuplicateKeyUpdate = node.onDuplicateKeyUpdate
      ? this.scopeDuplicateKey(
          table,
          node.onDuplicateKeyUpdate,
          source ? qualifier : undefined,
          tenantId,
        )
      : node.onDuplicateKeyUpdate

    return {
      ...node,
      columns,
      values,
      source,
      defaultValues,
      onConflict,
      onDuplicateKeyUpdate,
      flags: flags | QueryFlags.MultiTenantApplied,
    }
  }

  /**
   * INSERT ... SELECT: the tenant value rides in the projection. A projection
   * that cannot be matched to the column list (`*`, a different arity, in any
   * branch) cannot take it. A set operation is wrapped as
   * `SELECT src.*, ? FROM (...) AS src`: PG resolves an untyped parameter in
   * each branch of a UNION to text, which the target column then rejects.
   */
  private projectTenant(
    table: string,
    select: SelectNode,
    columns: string[],
    at: number,
    tenantId: unknown,
  ): SelectNode {
    if (columns.length === 0) {
      this.refuse(table, "INSERT ... SELECT without a column list cannot be given a tenant column")
    }
    this.checkBranches(table, select, columns, at, tenantId)
    if (at !== -1) return select
    if (!select.setOp) return { ...select, columns: [...select.columns, param(0, tenantId)] }
    return {
      ...createSelectNode(),
      columns: [{ type: "star", table: "src" }, param(0, tenantId)],
      from: { type: "subquery", query: { ...select, ctes: [] }, alias: "src" },
      ctes: select.ctes,
    }
  }

  private checkBranches(
    table: string,
    select: SelectNode,
    columns: string[],
    at: number,
    tenantId: unknown,
  ): void {
    if (select.columns.length === 0 || select.columns.some((c) => c.type === "star")) {
      this.refuse(table, "INSERT ... SELECT * cannot be given a tenant column; list the columns")
    }
    if (select.columns.length !== columns.length) {
      this.refuse(
        table,
        `the SELECT projects ${select.columns.length} columns for ${columns.length} insert columns`,
      )
    }
    if (at !== -1 && !this.isCurrentTenant(select.columns[at]!, tenantId)) {
      this.refuse(table, `it writes ${this.column} with something other than the current tenant id`)
    }
    for (let op = select.setOp; op; op = op.left) {
      this.checkBranches(table, op.query, columns, at, tenantId)
    }
  }

  private scopeConflict(
    table: string,
    onConflict: OnConflictNode,
    qualifier: string,
    tenantId: unknown,
  ): OnConflictNode {
    if (onConflict.action === "nothing") return onConflict
    this.assertWritesCurrentTenant(table, onConflict.action.set, tenantId)
    const guard = this.tenantCondition(qualifier, tenantId)
    return { ...onConflict, where: onConflict.where ? and(onConflict.where, guard) : guard }
  }

  private scopeDuplicateKey(
    table: string,
    updates: { column: string; value: ExpressionNode }[],
    qualifier: string | undefined,
    tenantId: unknown,
  ): { column: string; value: ExpressionNode }[] {
    this.assertWritesCurrentTenant(table, updates, tenantId)
    return updates.map((u) =>
      u.column === this.column
        ? u
        : {
            column: u.column,
            value: {
              type: "case",
              whens: [{ condition: this.tenantCondition(qualifier, tenantId), result: u.value }],
              else_: col(u.column, qualifier),
            },
          },
    )
  }

  /**
   * MERGE tenant isolation — **SECURITY CRITICAL**.
   *
   *  1. A listed source is replaced by `(SELECT * FROM src WHERE tenant_id = ?)`
   *     so it is filtered before matching — a predicate in ON would still let
   *     another tenant's source row reach WHEN NOT MATCHED. This holds whether
   *     or not the target is listed.
   *  2. A listed target gets `target.tenant_id = ?` in ON, so only its own
   *     tenant's rows can match.
   *  3. Rows that no source row matches (`WHEN NOT MATCHED BY SOURCE`) would
   *     include every other tenant's rows once ON excludes them, so those
   *     branches carry the same predicate.
   *  4. Every write of the tenant column must be the current tenant id, and a
   *     WHEN NOT MATCHED INSERT gets the column when it does not name it.
   */
  private transformMerge(node: MergeNode): MergeNode {
    const flags = node.flags ?? 0
    if (flags & QueryFlags.MultiTenantApplied) return node
    const targetListed = this.isTargetTable(node.target.name)
    const source =
      node.source.type === "table_ref" && this.isTargetTable(node.source.name)
        ? (deriveTable(this.scope, node.source, "read") ?? node.source)
        : node.source
    if (!targetListed && source === node.source) return node
    if (!targetListed) {
      return { ...node, source, flags: flags | QueryFlags.MultiTenantApplied }
    }

    const tenantId = this.getTenantId()
    const target = node.target.name
    const guard = (): ExpressionNode => this.tenantCondition(sourceName(node.target), tenantId)

    const whens = node.whens.map((w) => {
      if (w.type === "matched") {
        if (w.action === "update" && w.set) this.assertWritesCurrentTenant(target, w.set, tenantId)
        return w
      }
      if (w.type === "not_matched_by_source") {
        if (w.action === "update" && w.set) this.assertWritesCurrentTenant(target, w.set, tenantId)
        return { ...w, condition: w.condition ? and(w.condition, guard()) : guard() }
      }
      const at = w.columns.indexOf(this.column)
      if (at !== -1) {
        if (!this.isCurrentTenant(w.values[at]!, tenantId)) {
          this.refuse(
            target,
            `it writes ${this.column} with something other than the current tenant id`,
          )
        }
        return w
      }
      const patched: MergeWhenNotMatched = {
        ...w,
        columns: [...w.columns, this.column],
        values: [...w.values, param(0, tenantId)],
      }
      return patched
    })
    return {
      ...node,
      source,
      on: and(node.on, guard()),
      whens,
      flags: flags | QueryFlags.MultiTenantApplied,
    }
  }
}
