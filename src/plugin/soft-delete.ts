import { binOp, col, isNull, lit } from "../ast/expression.ts"
import type {
  ASTNode,
  DeleteNode,
  ExpressionNode,
  MergeNode,
  SelectNode,
  SoftDeleteMode,
  TableRefNode,
  UpdateNode,
} from "../ast/nodes.ts"
import { QueryFlags } from "../ast/nodes.ts"
import { softDeleteOf } from "../query/soft-delete.ts"
import { defaultKey } from "./bind.ts"
import {
  andInto,
  deriveTable,
  scopeDmlSources,
  scopeSelectSources,
  searchTablesOver,
  sourceName,
  withSearchTables,
} from "./row-scope.ts"
import type { RowScope, SearchTables } from "./row-scope.ts"
import { SOFT_DELETE } from "./soft-delete-tag.ts"
import type { SoftDeleting } from "./soft-delete-tag.ts"
import { markStructural } from "./structural.ts"
import { tableKey } from "./table-key.ts"
import type { TableKeys } from "./table-key.ts"
import type { PluginSchema, PluginTargets, SumakPlugin } from "./types.ts"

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
 * Automatically filters out soft-deleted rows of the configured tables by
 * adding `<column> IS NULL` (timestamp flag) or `<column> = FALSE` (boolean
 * flag) in every position a table is read in: FROM and every join (a deleted
 * row joined with LEFT JOIN reads as NULLs), UPDATE and its FROM, DELETE's
 * USING and joins, and a MERGE's source and target.
 *
 * DELETE is left alone — use `db.softDelete(table)` / `db.restore(table)`
 * for explicit soft-delete writes. If you call `db.deleteFrom(table)` on
 * a soft-delete table, you will get a hard DELETE.
 *
 * `.includeDeleted()` on the builder leaves the whole statement unfiltered;
 * `.onlyDeleted()` shows the deleted rows of its own table. A subquery built
 * separately keeps its own mode.
 *
 * ```ts
 * import { softDelete, sumak } from "sumak"
 * import { pgDialect } from "sumak/pg"
 *
 * const db = sumak({
 *   dialect: pgDialect(),
 *   schema,
 *   plugins: [softDelete({ tables: ["users"], column: "deletedAt" })],
 * })
 *
 * db.selectFrom("users").select("id").toSQL()
 * // SELECT "id" FROM "users" WHERE ("deletedAt" IS NULL)
 *
 * db.selectFrom("users").select("id").includeDeleted().toSQL()
 * // SELECT "id" FROM "users"
 *
 * db.softDelete("users").where(({ users }) => users.id.eq(1)).toSQL()
 * // UPDATE "users" SET "deletedAt" = CURRENT_TIMESTAMP
 * //   WHERE (("id" = $1) AND ("deletedAt" IS NULL))
 *
 * db.restore("users").where(({ users }) => users.id.eq(1)).toSQL()
 * // UPDATE "users" SET "deletedAt" = NULL
 * //   WHERE (("id" = $1) AND ("deletedAt" IS NOT NULL))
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
  /** @internal The builder of `db.softDelete()` and `db.restore()`. */
  start: typeof softDeleteOf
}

/** @internal */
export class SoftDeletePlugin implements SoftDeleting {
  readonly name = "soft-delete"
  readonly [SOFT_DELETE] = true
  readonly #tables: ReadonlySet<string>
  readonly #column: string
  readonly #flag: SoftDeleteFlag
  readonly #config: SoftDeletePluginConfig
  readonly #known: TableKeys | undefined
  readonly targets: PluginTargets
  readonly rowScope: SumakPlugin["rowScope"]

  readonly #search: SearchTables | undefined

  constructor(config: SoftDeletePluginConfig, known?: TableKeys, search?: SearchTables) {
    this.#search = search
    this.#config = config
    this.#known = known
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
    this.rowScope = {
      plugin: "softDelete",
      tables: [
        ...new Set([...config.tables, ...searchTablesOver(search, (key) => this.#tables.has(key))]),
      ],
    }
    if (new.target === SoftDeletePlugin) markStructural(this)
  }

  bind(schema: PluginSchema): SumakPlugin {
    if (this.#config.column !== undefined) return this
    const column = defaultKey(schema, "softDelete", "column", this.#config.tables, this.#column)
    return new SoftDeletePlugin({ ...this.#config, column })
  }

  forTables(tables: TableKeys): SumakPlugin {
    return new SoftDeletePlugin(this.#config, tables)
  }

  forSearchTables(search: SearchTables): SumakPlugin {
    return new SoftDeletePlugin(this.#config, this.#known, search)
  }

  #keyOf(ref: TableRefNode): string {
    return tableKey(ref, this.#known ?? this.#tables)
  }

  #listed(ref: TableRefNode): boolean {
    return this.#tables.has(this.#keyOf(ref))
  }

  /** Read the resolved configuration. Used by `db.softDelete()` / `db.restore()`. */
  getConfig(): ResolvedSoftDeleteConfig {
    return {
      tables: this.#tables,
      column: this.#column,
      flag: this.#flag,
      start: softDeleteOf,
    }
  }

  transformNode(node: ASTNode): ASTNode {
    switch (node.type) {
      case "select":
        return this.#transformSelect(node)
      case "update":
        return this.#transformUpdate(node)
      case "delete":
        return this.#transformDelete(node)
      case "merge":
        return this.#transformMerge(node)
      default:
        return node
    }
  }

  /**
   * `deleted_at IS NULL` (or `deleted = FALSE`) for a listed table, the opposite when `deleted`.
   */
  #condition(qualifier: string | undefined, deleted: boolean): ExpressionNode {
    const column = col(this.#column, qualifier)
    return this.#flag === "timestamp" ? isNull(column, deleted) : binOp("=", column, lit(deleted))
  }

  /** `onlyDeleted()` inverts the statement's own table; every other position still reads live rows. */
  #scope(mode: SoftDeleteMode | undefined): RowScope {
    const scope: RowScope = {
      plugin: "softDelete",
      flag: QueryFlags.SoftDeleteApplied,
      predicate: (table, qualifier, action, own) => {
        // `deleteFrom()` on a listed table is a hard delete.
        if (!this.#listed(table) || action === "delete") return undefined
        return this.#condition(qualifier, own && mode === "only")
      },
    }
    return withSearchTables(scope, this.#search, (table) => this.#keyOf(table))
  }

  #transformSelect(node: SelectNode): SelectNode {
    const flags = node.flags ?? 0
    if (flags & QueryFlags.SoftDeleteApplied || node.softDeleteMode === "include") return node
    const scoped = scopeSelectSources(node, this.#scope(node.softDeleteMode))
    if (scoped.from === node.from && scoped.joins === node.joins && scoped.where === node.where) {
      return node
    }
    return { ...node, ...scoped, flags: flags | QueryFlags.SoftDeleteApplied }
  }

  #transformUpdate(node: UpdateNode): UpdateNode {
    const flags = node.flags ?? 0
    if (flags & QueryFlags.SoftDeleteApplied || node.softDeleteMode === "include") return node
    const scoped = scopeDmlSources({
      scope: this.#scope(node.softDeleteMode),
      target: node.table,
      extra: node.from,
      joins: node.joins,
      where: node.where,
      targetAction: "update",
    })
    if (scoped.joins === node.joins && scoped.where === node.where) return node
    return { ...node, ...scoped, flags: flags | QueryFlags.SoftDeleteApplied }
  }

  #transformDelete(node: DeleteNode): DeleteNode {
    const flags = node.flags ?? 0
    if (flags & QueryFlags.SoftDeleteApplied) return node
    const scoped = scopeDmlSources({
      scope: this.#scope(undefined),
      target: node.table,
      extra: node.using,
      joins: node.joins,
      where: node.where,
      targetAction: "delete",
    })
    if (scoped.joins === node.joins && scoped.where === node.where) return node
    return { ...node, ...scoped, flags: flags | QueryFlags.SoftDeleteApplied }
  }

  /**
   * A deleted target row does not match, so it falls through to WHEN NOT MATCHED. That also makes
   * it a row no source row matches, so WHEN NOT MATCHED BY SOURCE carries the predicate too;
   * without it that branch would write (or hard-delete) every soft-deleted row.
   */
  #transformMerge(node: MergeNode): MergeNode {
    const flags = node.flags ?? 0
    if (flags & QueryFlags.SoftDeleteApplied) return node
    const source =
      node.source.type === "table_ref"
        ? (deriveTable(this.#scope(undefined), node.source, "read") ?? node.source)
        : node.source
    const applied = flags | QueryFlags.SoftDeleteApplied
    if (!this.#listed(node.target)) {
      return source === node.source ? node : { ...node, source, flags: applied }
    }
    const alive = this.#condition(sourceName(node.target), false)
    return {
      ...node,
      source,
      on: andInto(node.on, alive),
      whens: node.whens.map((w) =>
        w.type === "not_matched_by_source" ? { ...w, condition: andInto(w.condition, alive) } : w,
      ),
      flags: applied,
    }
  }
}
