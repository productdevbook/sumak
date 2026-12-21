import { and, binOp, col, eq, param } from "../ast/expression.ts"
import type { ASTNode, InsertNode, TableRefNode, UpdateNode } from "../ast/nodes.ts"
import { QueryFlags } from "../ast/nodes.ts"
import { defaultKey } from "./bind.ts"
import { sourceName } from "./row-scope.ts"
import { tableKey } from "./table-key.ts"
import type { TableKeys } from "./table-key.ts"
import type { PluginSchema, PluginTargets, SumakPlugin } from "./types.ts"

export interface OptimisticLockConfig {
  tables: string[]
  column?: string
  currentVersion?: number | (() => number)
  /** Version seeded on every INSERT. Defaults to 1. */
  initialVersion?: number
}

/**
 * Plugin that implements optimistic locking for configured tables.
 *
 * On UPDATE for configured tables:
 * 1. Adds `WHERE version = :currentVersion` (ANDed with existing WHERE)
 * 2. Adds `SET version = version + 1` to the SET clause
 *
 * `currentVersion` accepts a value OR a function that returns the value per-query.
 * Use a function when the version varies per row/request:
 *
 * ```ts
 * import { optimisticLock, sumak } from "sumak"
 * import { pgDialect } from "sumak/pg"
 *
 * let rowVersion = 3
 *
 * const db = sumak({
 *   dialect: pgDialect(),
 *   schema,
 *   plugins: [optimisticLock({ tables: ["users"], currentVersion: () => rowVersion })],
 * })
 *
 * // Before an update, set rowVersion to the version of the row you read.
 * db.update("users").set({ name: "Bob" }).where(({ users }) => users.id.eq(1)).toSQL()
 * // UPDATE "users" SET "name" = $1, "version" = ("version" + 1)
 * //   WHERE (("id" = $2) AND ("version" = $3))
 * // params: ["Bob", 1, 3]
 * ```
 *
 * @internal
 */
export class OptimisticLockPlugin implements SumakPlugin {
  readonly name = "optimistic-lock"
  private tables: ReadonlySet<string>
  private column: string
  private getVersion: () => number
  private initialVersion: number
  private readonly config: OptimisticLockConfig
  private readonly known: TableKeys | undefined
  readonly targets: PluginTargets

  constructor(config: OptimisticLockConfig, known?: TableKeys) {
    this.config = config
    this.known = known
    this.tables = new Set(config.tables)
    this.targets = {
      tables: [...config.tables],
      columns:
        config.column === undefined
          ? []
          : config.tables.map((table) => ({ table, column: config.column! })),
    }
    this.column = config.column ?? "version"
    const curr = config.currentVersion ?? 1
    this.getVersion = typeof curr === "function" ? curr : () => curr as number
    this.initialVersion = config.initialVersion ?? 1
  }

  bind(schema: PluginSchema): SumakPlugin {
    if (this.config.column !== undefined) return this
    const column = defaultKey(schema, "optimisticLock", "column", this.config.tables, this.column)
    return new OptimisticLockPlugin({ ...this.config, column })
  }

  forTables(tables: TableKeys): SumakPlugin {
    return new OptimisticLockPlugin(this.config, tables)
  }

  private isTarget(ref: TableRefNode): boolean {
    return this.tables.has(tableKey(ref, this.known ?? this.tables))
  }

  transformNode(node: ASTNode): ASTNode {
    if (node.type === "update") return this.transformUpdate(node)
    if (node.type === "insert") return this.transformInsert(node)
    return node
  }

  /**
   * Append `version = :initial` to every inserted row so the column is
   * never NULL. Without this, `WHERE version = :current` on the next
   * UPDATE never matches (NULL ≠ anything), locking the row out of all
   * updates. Idempotent via `OptimisticLockApplied` on the InsertNode
   * flags.
   */
  private transformInsert(node: InsertNode): InsertNode {
    if (!this.isTarget(node.table)) return node
    const flags = node.flags ?? 0
    if (flags & QueryFlags.OptimisticLockApplied) return node
    // If the caller already provides the version column, don't
    // duplicate it.
    if (node.columns.includes(this.column)) return node
    // INSERT ... DEFAULT VALUES can't be extended — the shape has no
    // slot for an explicit column/value. Leave it; caller gets whatever
    // DDL DEFAULT the schema defines.
    if (node.defaultValues) return node
    const initial = this.initialVersion
    const columns = [...node.columns, this.column]
    const values = node.values.map((row) => [...row, { type: "literal" as const, value: initial }])
    return { ...node, columns, values, flags: flags | QueryFlags.OptimisticLockApplied }
  }

  private transformUpdate(node: UpdateNode): UpdateNode {
    if (!this.isTarget(node.table)) return node
    const flags = node.flags ?? 0
    // Idempotent — double registration or re-compile would otherwise
    // emit `SET version = version + 1, version = version + 1` (duplicate
    // column — PG rejects it, other dialects pick a value nondeterministic).
    if (flags & QueryFlags.OptimisticLockApplied) return node

    const joined = node.from !== undefined || node.joins.length > 0
    const version = col(this.column, joined ? sourceName(node.table) : undefined)
    const versionCondition = eq(version, param(0, this.getVersion()))
    const where = node.where ? and(node.where, versionCondition) : versionCondition

    const versionIncrement = binOp("+", version, { type: "literal", value: 1 })
    const set = [...node.set, { column: this.column, value: versionIncrement }]

    return { ...node, set, where, flags: flags | QueryFlags.OptimisticLockApplied }
  }
}
