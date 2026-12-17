import { and, binOp, col, isNull, lit } from "../ast/expression.ts"
import type {
  ASTNode,
  ExpressionNode,
  MergeNode,
  SelectNode,
  TableRefNode,
  UpdateNode,
} from "../ast/nodes.ts"
import { QueryFlags } from "../ast/nodes.ts"
import type { PluginTargets, SumakPlugin } from "./types.ts"

/**
 * How the soft-delete column records its state.
 *
 * - `"timestamp"` (default) — column is a nullable timestamp; `NULL` means
 *   alive, any value means deleted. Filter is `WHERE deleted_at IS NULL`.
 * - `"boolean"` — column is a boolean; `FALSE` means alive, `TRUE` means
 *   deleted. Filter is `WHERE deleted = FALSE`. Hibernate 6.4-style; faster
 *   to index on some databases.
 */
export type SoftDeleteFlag = "timestamp" | "boolean"

export interface SoftDeletePluginConfig {
  tables: string[]
  /** Column name. Default: `deleted_at` (timestamp) or `deleted` (boolean). */
  column?: string
  /** Storage mode. Default: `"timestamp"`. */
  flag?: SoftDeleteFlag
}

/**
 * Automatically filters out soft-deleted rows on SELECT/UPDATE for the
 * configured tables by adding `WHERE <column> IS NULL` (timestamp flag)
 * or `WHERE <column> = FALSE` (boolean flag).
 *
 * DELETE is left alone — use `db.softDelete(table)` / `db.restore(table)`
 * for explicit soft-delete writes. If you call `db.deleteFrom(table)` on
 * a soft-delete table, you will get a hard DELETE.
 *
 * Bypass the filter with `.includeDeleted()` on the builder, or view only
 * deleted rows with `.onlyDeleted()`.
 *
 * ```ts
 * sumak({
 *   plugins: [softDelete({ tables: ["users"] })],
 *   ...
 * })
 *
 * db.selectFrom("users").toSQL()
 * // SELECT * FROM "users" WHERE "deleted_at" IS NULL
 *
 * db.selectFrom("users").includeDeleted().toSQL()
 * // SELECT * FROM "users"
 *
 * db.softDelete("users").where(({ id }) => id.eq(1)).toSQL()
 * // UPDATE "users" SET "deleted_at" = CURRENT_TIMESTAMP WHERE ("id" = $1) AND "deleted_at" IS NULL
 *
 * db.restore("users").where(({ id }) => id.eq(1)).toSQL()
 * // UPDATE "users" SET "deleted_at" = NULL WHERE ("id" = $1) AND "deleted_at" IS NOT NULL
 * ```
 */
/**
 * Resolved soft-delete configuration — read-only view of a SoftDeletePlugin.
 * Returned by the plugin's `getConfig()` method.
 */
export interface ResolvedSoftDeleteConfig {
  tables: ReadonlySet<string>
  column: string
  flag: SoftDeleteFlag
}

export class SoftDeletePlugin implements SumakPlugin {
  readonly name = "soft-delete"
  readonly #tables: ReadonlySet<string>
  readonly #column: string
  readonly #flag: SoftDeleteFlag
  readonly targets: PluginTargets

  constructor(config: SoftDeletePluginConfig) {
    this.targets = {
      tables: [...config.tables],
      columns:
        config.column === undefined
          ? []
          : config.tables.map((table) => ({ table, column: config.column! })),
    }
    this.#flag = config.flag ?? "timestamp"
    this.#column = config.column ?? (this.#flag === "timestamp" ? "deleted_at" : "deleted")
    this.#tables = new Set(config.tables)
  }

  /** Read the resolved configuration. Used by `db.softDelete()` / `db.restore()`. */
  getConfig(): ResolvedSoftDeleteConfig {
    return { tables: this.#tables, column: this.#column, flag: this.#flag }
  }

  transformNode(node: ASTNode): ASTNode {
    switch (node.type) {
      case "select":
        return this._transformSelect(node)
      case "update":
        return this._transformUpdate(node)
      case "merge":
        return this._transformMerge(node)
      default:
        // DELETE intentionally unchanged — `deleteFrom` means hard delete.
        return node
    }
  }

  private _isTargetTable(tableName: string): boolean {
    return this.#tables.has(tableName)
  }

  /**
   * The predicate that means "row is alive".
   *   timestamp: deleted_at IS NULL
   *   boolean:   deleted = FALSE
   */
  private _aliveCondition(table?: string): ExpressionNode {
    if (this.#flag === "timestamp") return isNull(col(this.#column, table))
    return binOp("=", col(this.#column, table), lit(false))
  }

  /** Inverse — "row is deleted". */
  private _deletedCondition(table?: string): ExpressionNode {
    if (this.#flag === "timestamp") return isNull(col(this.#column, table), true)
    return binOp("=", col(this.#column, table), lit(true))
  }

  private _addCondition(
    existing: ExpressionNode | undefined,
    cond: ExpressionNode,
  ): ExpressionNode {
    return existing ? and(existing, cond) : cond
  }

  private _transformSelect(node: SelectNode): SelectNode {
    const flags = node.flags ?? 0
    // Already filtered → idempotent skip.
    if (flags & QueryFlags.SoftDeleteApplied) return node
    // User opted out of the automatic filter.
    if (node.softDeleteMode === "include") return node

    const fromIsTarget =
      node.from && node.from.type === "table_ref" && this._isTargetTable(node.from.name)

    // Rewrite any JOINed soft-delete tables too — a hidden `users` join
    // would otherwise surface deleted rows through the join.
    const joins = this._filterJoins(node.joins)
    const changedJoins = joins !== node.joins

    if (!fromIsTarget && !changedJoins) return node

    const fromTable = node.from as TableRefNode
    const qualifier =
      fromIsTarget && node.joins.length > 0 ? (fromTable.alias ?? fromTable.name) : undefined
    const cond =
      node.softDeleteMode === "only"
        ? this._deletedCondition(qualifier)
        : this._aliveCondition(qualifier)

    return {
      ...node,
      where: fromIsTarget ? this._addCondition(node.where, cond) : node.where,
      joins,
      flags: flags | QueryFlags.SoftDeleteApplied,
    }
  }

  private _transformUpdate(node: UpdateNode): UpdateNode {
    const flags = node.flags ?? 0
    if (flags & QueryFlags.SoftDeleteApplied) return node
    if (node.softDeleteMode === "include") return node
    if (!this._isTargetTable(node.table.name)) return node
    const qualifier =
      node.from || node.joins.length > 0 ? (node.table.alias ?? node.table.name) : undefined
    const cond =
      node.softDeleteMode === "only"
        ? this._deletedCondition(qualifier)
        : this._aliveCondition(qualifier)
    return {
      ...node,
      where: this._addCondition(node.where, cond),
      flags: flags | QueryFlags.SoftDeleteApplied,
    }
  }

  /**
   * MERGE soft-delete integration.
   *
   * When the target is a soft-delete table, we qualify the match predicate
   * (`ON`) with `target.<column> IS NULL` so soft-deleted rows are treated
   * as non-existent — they don't match and fall through to WHEN NOT MATCHED.
   *
   * The target column reference is emitted qualified (`<table>.<col>`) so
   * the predicate binds to the MERGE target rather than the source.
   */
  private _transformMerge(node: MergeNode): MergeNode {
    const flags = node.flags ?? 0
    // Idempotent — if another pass already added the predicate, skip.
    if (flags & QueryFlags.SoftDeleteApplied) return node
    if (!this._isTargetTable(node.target.name)) return node
    const qualified: ExpressionNode = {
      type: "column_ref",
      table: node.target.alias ?? node.target.name,
      column: this.#column,
    }
    const aliveCond: ExpressionNode =
      this.#flag === "timestamp"
        ? { type: "is_null", expr: qualified, negated: false }
        : binOp("=", qualified, lit(false))
    return {
      ...node,
      on: and(node.on, aliveCond),
      flags: flags | QueryFlags.SoftDeleteApplied,
    }
  }

  /**
   * For each JOIN targeting a soft-delete table, append the alive condition
   * to the join's ON clause. Used by _transformSelect.
   *
   * ## Join-type semantics
   *
   * - **INNER JOIN** — predicate added to `ON`. Filters deleted rows out
   *   of the result set (correct).
   * - **LEFT / RIGHT / FULL JOIN** — LEFT/outer-joined rows with a deleted
   *   target would NOT be filtered by adding `AND deleted_at IS NULL` to
   *   `ON`; instead they would appear with NULL-valued joined columns.
   *   That is a silent semantic surprise, so we leave outer joins alone.
   *   If you want to hide deleted rows from an outer join, filter them in
   *   your `WHERE` clause explicitly, or use INNER JOIN.
   * - **CROSS JOIN** — no `ON` clause; irrelevant.
   * - **Subquery join** — we recursively transform the subquery's own
   *   SELECT so any soft-delete tables inside it get filtered.
   */
  private _filterJoins(
    joins: import("../ast/nodes.ts").JoinNode[],
  ): import("../ast/nodes.ts").JoinNode[] {
    let changed = false
    const out = joins.map((j) => {
      const t = j.table
      // Subquery join — recurse so soft-delete tables inside the subquery
      // still get filtered. Without this, `innerJoinLateral(subqueryFromUsers)`
      // would silently bypass the plugin.
      if (t.type === "subquery") {
        const rewrittenInner = this._transformSelect(t.query)
        if (rewrittenInner === t.query) return j
        changed = true
        return { ...j, table: { ...t, query: rewrittenInner } }
      }
      if (t.type !== "table_ref" || !this._isTargetTable(t.name)) return j
      // Only INNER JOIN gets the predicate added to ON — adding it to a
      // LEFT/RIGHT/FULL JOIN's ON changes semantics in a confusing way.
      if (j.joinType !== "INNER") return j
      changed = true
      const cond = this._aliveCondition(t.alias ?? t.name)
      const on = j.on ? and(j.on, cond) : cond
      return { ...j, on }
    })
    return changed ? out : joins
  }
}
