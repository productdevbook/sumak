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
  SetOperation,
  TableRefNode,
  UpdateNode,
} from "../ast/nodes.ts"
import { createSelectNode, QueryFlags } from "../ast/nodes.ts"
import { mapPreserve } from "../ast/walker.ts"
import { isPlaceholder } from "../builder/compiled.ts"
import { CrossTenantJoinError, RowScopeError, InvalidConfigError } from "../errors.ts"
import { defaultKey } from "./bind.ts"
import { ContextValue, currentBinding, currentContext, LateValue } from "./late-bound.ts"
import {
  deriveTable,
  keepsItself,
  scopeDmlSources,
  scopeSelectSources,
  searchTablesOver,
  sourceName,
  sourceTable,
  viewGuard,
  withSearchTables,
} from "./row-scope.ts"
import type { RowScope, SearchTables } from "./row-scope.ts"
import { markStructural } from "./structural.ts"
import { tableKey } from "./table-key.ts"
import type { TableKeys } from "./table-key.ts"
import type { PluginSchema, PluginTargets, PluginViews, SumakPlugin } from "./types.ts"

export interface MultiTenantConfig {
  tables: string[]
  column?: string
  /**
   * The current tenant's id, or a function that returns it. The function gets what
   * `db.withContext()` was given.
   */
  tenantId: {} | null | undefined | ((context: any) => unknown)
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

function replaceAt<T>(list: T[], at: number, next: (value: T) => T): T[] {
  return at === -1 ? list : list.map((value, i) => (i === at ? next(value) : value))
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
 *   VALUES). A value written to the tenant column (INSERT, UPDATE SET, MERGE
 *   insert) must be the current tenant id, or a {@link RowScopeError} is
 *   thrown. Upserts only update the tenant's own rows, and their update (also
 *   MERGE's) cannot assign the tenant column; `INSERT OR REPLACE` is refused.
 * - MERGE: a listed source is filtered before matching; the target predicate
 *   stays in ON and also guards WHEN NOT MATCHED BY SOURCE.
 *
 * `tenantId` accepts a value OR a function that returns the value per-query.
 * Use a function for per-request tenant resolution (JWT, session, etc.); a compiled query reads it
 * at every call. It receives the context of the instance (`db.withContext()`). An id of `undefined`
 * or `null` throws {@link RowScopeError}.
 *
 * ```ts
 * import { multiTenant, sumak } from "sumak"
 * import { pgDialect } from "sumak/pg"
 *
 * declare function getCurrentTenantId(): number
 *
 * const db = sumak({
 *   dialect: pgDialect(),
 *   schema,
 *   plugins: [multiTenant({ tables: ["users", "posts"], tenantId: () => getCurrentTenantId() })],
 * })
 * ```
 *
 * @internal
 */
export class MultiTenantPlugin implements SumakPlugin {
  readonly name = "multi-tenant"
  private tables: ReadonlySet<string>
  private column: string
  private readonly readTenantId: (context: unknown) => unknown
  private readonly perRequest: boolean
  private strict: boolean
  readonly targets: PluginTargets
  readonly rowScope: SumakPlugin["rowScope"]

  private readonly config: MultiTenantConfig
  private readonly guard: ((node: ASTNode) => void) | undefined
  private readonly known: TableKeys | undefined
  private readonly views: PluginViews | undefined

  private readonly scope: RowScope
  /** The listed tables and the FTS5 tables over them. */
  private readonly governed: ReadonlySet<string>

  constructor(
    config: MultiTenantConfig,
    views?: PluginViews,
    known?: TableKeys,
    search?: SearchTables,
  ) {
    if (!Array.isArray(config.tables) || config.tables.length === 0) {
      throw new InvalidConfigError(
        "multiTenant: `tables` must list at least one table — without it no query is filtered.",
      )
    }
    this.config = config
    this.known = known
    this.views = views
    this.tables = new Set(config.tables)
    this.governed = new Set([
      ...config.tables,
      ...searchTablesOver(search, (key) => this.tables.has(key)),
    ])
    this.rowScope = { plugin: "multiTenant", tables: [...this.governed] }
    this.scope = withSearchTables(
      {
        plugin: "multiTenant",
        flag: QueryFlags.MultiTenantApplied,
        predicate: (table, qualifier) =>
          this.isTargetTable(table)
            ? this.tenantCondition(qualifier, this.tenantId(this.keyOf(table)))
            : undefined,
      },
      search,
      (table) => this.keyOf(table),
    )
    this.guard =
      views &&
      viewGuard({
        plugin: "multiTenant",
        option: "`tables`",
        scoped: (name) => this.governed.has(name),
        scopedNames: config.tables,
        accepted: config.unscopedViews ?? [],
        views,
        keys: known ?? this.tables,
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
    this.perRequest = typeof config.tenantId === "function"
    this.readTenantId = this.perRequest
      ? (config.tenantId as (context: unknown) => unknown)
      : () => config.tenantId
    this.strict = config.strict ?? false
    if (new.target === MultiTenantPlugin) markStructural(this)
  }

  bind(schema: PluginSchema): SumakPlugin {
    if (this.config.column !== undefined) return this
    const column = defaultKey(schema, "multiTenant", "column", this.config.tables, this.column)
    return new MultiTenantPlugin({ ...this.config, column })
  }

  forTables(tables: TableKeys): SumakPlugin {
    return new MultiTenantPlugin(this.config, this.views, tables)
  }

  forViews(views: PluginViews): SumakPlugin {
    return new MultiTenantPlugin(this.config, views, this.known)
  }

  forSearchTables(search: SearchTables): SumakPlugin {
    return new MultiTenantPlugin(this.config, this.views, this.known, search)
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

  private keyOf(ref: TableRefNode): string {
    return tableKey(ref, this.known ?? this.tables)
  }

  private isTargetTable(ref: TableRefNode): boolean {
    return this.tables.has(this.keyOf(ref))
  }

  /**
   * Build the `<qualifier?>.tenant_id = ?` predicate. The qualifier is given
   * whenever more than one table is in scope — an unqualified `tenant_id`
   * would be ambiguous across them — and omitted for a single table so the
   * common case stays readable.
   */
  private tenantCondition(qualifier: string | undefined, tenantId: unknown): ExpressionNode {
    const ref: ExpressionNode = qualifier
      ? { type: "column_ref", table: qualifier, column: this.column }
      : col(this.column)
    return eq(ref, param(0, tenantId))
  }

  private readId(table: string, context: unknown): unknown {
    const id = this.readTenantId(context)
    if (id === undefined || id === null) this.refuse(table, `tenantId() returned ${id}`)
    return id
  }

  /** The id to bind for `table`: read now, or per call when a compiled query reuses the statement. */
  private tenantId(table: string): unknown {
    if (currentBinding()?.template === true) return this.idOfEachCall(table)
    const context = currentContext()
    return this.perRequest && currentBinding()
      ? new LateValue(() => this.readId(table, context))
      : this.readId(table, context)
  }

  /** On its own, so that its closure does not hold the context `tenantId()` reads. */
  private idOfEachCall(table: string): ContextValue {
    return new ContextValue((context) => this.readId(table, context))
  }

  /**
   * A value the statement itself writes to the tenant column. It must be the current id; with a
   * late-bound id that can only be told when the query is called, so the check moves there.
   */
  private ownTenant(table: string, expr: ExpressionNode, tenantId: unknown): ExpressionNode {
    // The value is compared, so a kept text would have to compare it again: compile each call.
    const binding = currentBinding()
    if (binding?.template === true) binding.perCall = true
    const foreign = `it writes ${this.column} with something other than the current tenant id`
    if ((expr.type !== "param" && expr.type !== "literal") || isPlaceholder(expr.value)) {
      return this.refuse(table, foreign)
    }
    const written: unknown = expr.value
    if (!(tenantId instanceof LateValue)) {
      return sameTenant(written, tenantId) ? expr : this.refuse(table, foreign)
    }
    return param(
      0,
      new LateValue(() => {
        const id = tenantId.read()
        return sameTenant(written, id) ? id : this.refuse(table, foreign)
      }),
    )
  }

  private refuse(table: string, reason: string): never {
    throw new RowScopeError({ plugin: "multiTenant", table, reason })
  }

  /**
   * MySQL has no WHERE on an upsert's update, so each assignment carries the tenant check itself
   * and reads the row as the assignments before it left it: assigning the tenant column would open
   * another tenant's row to the rest.
   */
  private refuseTenantAssignment(table: string, set: readonly { column: string }[]): void {
    if (set.some((s) => s.column === this.column)) {
      this.refuse(table, "the tenant column cannot be assigned in an upsert's update")
    }
  }

  private ownAssignments(
    table: string,
    set: { column: string; value: ExpressionNode }[],
    tenantId: unknown,
  ): { column: string; value: ExpressionNode }[] {
    return mapPreserve(set, (s) => {
      if (s.column !== this.column) return s
      const value = this.ownTenant(table, s.value, tenantId)
      return value === s.value ? s : { ...s, value }
    })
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
    const names = [node.from, ...node.joins.map((j) => j.table)].flatMap((source) => {
      const ref = sourceTable(source)
      return ref === undefined
        ? []
        : [{ key: this.keyOf(ref), listed: this.governed.has(this.keyOf(ref)) }]
    })
    const listed = names.find((n) => n.listed)?.key
    const unlisted = names.find((n) => !n.listed)?.key
    if (listed !== undefined && unlisted !== undefined) {
      throw new CrossTenantJoinError({ table: listed, joinedTable: unlisted })
    }
  }

  private transformUpdate(node: UpdateNode): UpdateNode {
    const flags = node.flags ?? 0
    if (flags & QueryFlags.MultiTenantApplied) return node
    const table = this.keyOf(node.table)
    const set = this.isTargetTable(node.table)
      ? this.ownAssignments(table, node.set, this.tenantId(table))
      : node.set
    const scoped = scopeDmlSources({
      scope: this.scope,
      target: node.table,
      extra: node.from,
      joins: node.joins,
      where: node.where,
      targetAction: "update",
    })
    if (scoped.joins === node.joins && scoped.where === node.where) return node
    return { ...node, ...scoped, set, flags: flags | QueryFlags.MultiTenantApplied }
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
    const table = this.keyOf(node.table)
    if (!this.isTargetTable(node.table)) return node
    if (node.insertMode === "INSERT OR REPLACE") {
      this.refuse(table, "INSERT OR REPLACE deletes the conflicting row whichever tenant owns it")
    }

    const tenantId = this.tenantId(table)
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
        values = mapPreserve(values, (row) =>
          replaceAt(row, at, (value) => this.ownTenant(table, value, tenantId)),
        )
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
    const owned = this.ownBranches(table, select, columns, at, tenantId)
    if (at !== -1) return owned
    if (!select.setOp) return { ...select, columns: [...select.columns, param(0, tenantId)] }
    return {
      ...createSelectNode(),
      columns: [{ type: "star", table: "src" }, param(0, tenantId)],
      from: { type: "subquery", query: { ...select, ctes: [] }, alias: "src" },
      ctes: select.ctes,
    }
  }

  private ownBranches(
    table: string,
    select: SelectNode,
    columns: string[],
    at: number,
    tenantId: unknown,
  ): SelectNode {
    if (select.columns.length === 0 || select.columns.some((c) => c.type === "star")) {
      this.refuse(table, "INSERT ... SELECT * cannot be given a tenant column; list the columns")
    }
    if (select.columns.length !== columns.length) {
      this.refuse(
        table,
        `the SELECT projects ${select.columns.length} columns for ${columns.length} insert columns`,
      )
    }
    const projected = replaceAt(select.columns, at, (c) => this.ownTenant(table, c, tenantId))
    const ownOp = (op: SetOperation): SetOperation => ({
      ...op,
      query: this.ownBranches(table, op.query, columns, at, tenantId),
      ...(op.left ? { left: ownOp(op.left) } : {}),
    })
    const setOp = select.setOp && ownOp(select.setOp)
    return { ...select, columns: projected, ...(setOp ? { setOp } : {}) }
  }

  private scopeConflict(
    table: string,
    onConflict: OnConflictNode,
    qualifier: string,
    tenantId: unknown,
  ): OnConflictNode {
    if (onConflict.action === "nothing") return onConflict
    this.refuseTenantAssignment(table, onConflict.action.set)
    const guard = this.tenantCondition(qualifier, tenantId)
    return {
      ...onConflict,
      where: onConflict.where ? and(onConflict.where, guard) : guard,
    }
  }

  private scopeDuplicateKey(
    table: string,
    updates: { column: string; value: ExpressionNode }[],
    qualifier: string | undefined,
    tenantId: unknown,
  ): { column: string; value: ExpressionNode }[] {
    // `.doNothing()` on MySQL is the assignment `c = c`, possibly on the tenant column.
    this.refuseTenantAssignment(
      table,
      updates.filter((u) => !keepsItself(u)),
    )
    return updates.map((u) => ({
      column: u.column,
      value: {
        type: "case",
        whens: [{ condition: this.tenantCondition(qualifier, tenantId), result: u.value }],
        else_: col(u.column, qualifier),
      },
    }))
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
   *  4. No UPDATE branch may assign the tenant column. A WHEN NOT MATCHED INSERT
   *     writes the current tenant id and gets the column when it does not name it.
   */
  private transformMerge(node: MergeNode): MergeNode {
    const flags = node.flags ?? 0
    if (flags & QueryFlags.MultiTenantApplied) return node
    const targetListed = this.isTargetTable(node.target)
    const source =
      node.source.type === "table_ref" && this.governed.has(this.keyOf(node.source))
        ? (deriveTable(this.scope, node.source, "read") ?? node.source)
        : node.source
    if (!targetListed && source === node.source) return node
    if (!targetListed) {
      return { ...node, source, flags: flags | QueryFlags.MultiTenantApplied }
    }

    const target = this.keyOf(node.target)
    const tenantId = this.tenantId(target)
    const guard = (): ExpressionNode => this.tenantCondition(sourceName(node.target), tenantId)

    const whens = node.whens.map((w) => {
      if (w.type === "matched") {
        this.refuseTenantAssignment(target, w.set ?? [])
        return w
      }
      if (w.type === "not_matched_by_source") {
        this.refuseTenantAssignment(target, w.set ?? [])
        return { ...w, condition: w.condition ? and(w.condition, guard()) : guard() }
      }
      const at = w.columns.indexOf(this.column)
      if (at !== -1) {
        const values = replaceAt(w.values, at, (v) => this.ownTenant(target, v, tenantId))
        return { ...w, values }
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
