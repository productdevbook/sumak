import { fn, param } from "../ast/expression.ts"
import type {
  ASTNode,
  ExpressionNode,
  InsertNode,
  MergeNode,
  MergeWhenNotMatched,
  TableRefNode,
  UpdateNode,
} from "../ast/nodes.ts"
import { defaultKey } from "./bind.ts"
import { currentBinding, currentContext } from "./late-bound.ts"
import { markStructural } from "./structural.ts"
import { tableKey } from "./table-key.ts"
import type { TableKeys } from "./table-key.ts"
import type { PluginSchema, PluginTargets, SumakPlugin } from "./types.ts"

export interface AuditTimestampConfig {
  tables: string[]
  createdAt?: string
  updatedAt?: string
  /**
   * Resolver for the current user's id — called once per DML the
   * plugin fires on. The return value goes into the `createdBy` /
   * `updatedBy` columns. `undefined` means "no current user" and
   * those columns get left out (rather than inserted as NULL, which
   * would collide with a NOT NULL constraint on day-one schemas).
   *
   * It receives what `db.withContext()` was given: `(ctx) => ctx.user?.id`. A compiled INSERT,
   * UPDATE or MERGE of a listed table asks at every call, and compiles again for it.
   */
  userId?: (context: any) => unknown
  /**
   * Column name for the user who inserted the row. Ignored unless
   * `userId` is also set. Default: `"created_by"`.
   */
  createdBy?: string
  /**
   * Column name for the user who last updated the row. Ignored
   * unless `userId` is also set. Default: `"updated_by"`.
   */
  updatedBy?: string
}

/**
 * Plugin that auto-injects created_at/updated_at timestamps.
 *
 * - INSERT: adds created_at and updated_at columns with CURRENT_TIMESTAMP
 * - UPDATE: adds updated_at = CURRENT_TIMESTAMP to the SET clause
 *
 * We emit `CURRENT_TIMESTAMP` rather than `NOW()` because the former is
 * a niladic SQL:92 keyword the printer emits bare (not as a function
 * call). It's portable across pg/mysql/sqlite/mssql; `NOW()` is
 * MySQL/PG-only and fails on MSSQL and SQLite.
 *
 * ```ts
 * import { audit, sumak } from "sumak"
 * import { pgDialect } from "sumak/pg"
 *
 * const db = sumak({ dialect: pgDialect(), schema, plugins: [audit({ tables: ["users", "posts"] })] })
 *
 * db.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).toSQL()
 * // INSERT INTO "users" ("name", "email", "created_at", "updated_at")
 * //   VALUES ($1, $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
 * ```
 *
 * @internal
 */
export class AuditTimestampPlugin implements SumakPlugin {
  readonly name = "audit-timestamp"
  private tables: ReadonlySet<string>
  private createdAt: string
  private updatedAt: string
  private getUserId: ((context: unknown) => unknown) | undefined
  private createdBy: string
  private updatedBy: string
  private readonly config: AuditTimestampConfig
  private readonly known: TableKeys | undefined
  readonly targets: PluginTargets

  constructor(config: AuditTimestampConfig, known?: TableKeys) {
    this.config = config
    this.known = known
    this.tables = new Set(config.tables)
    this.targets = {
      tables: [...config.tables],
      columns: config.tables.flatMap((table) =>
        [config.createdAt, config.updatedAt, config.createdBy, config.updatedBy]
          .filter((column): column is string => column !== undefined)
          .map((column) => ({ table, column })),
      ),
    }
    this.createdAt = config.createdAt ?? "created_at"
    this.updatedAt = config.updatedAt ?? "updated_at"
    this.getUserId = config.userId
    this.createdBy = config.createdBy ?? "created_by"
    this.updatedBy = config.updatedBy ?? "updated_by"
    // Whether a statement has the columns of the user depends on what `userId` returns.
    if (config.userId === undefined && new.target === AuditTimestampPlugin) markStructural(this)
  }

  bind(schema: PluginSchema): SumakPlugin {
    const { config } = this
    const tables = config.tables
    const resolve = (option: string, given: string | undefined, databaseName: string): string =>
      given ?? defaultKey(schema, "audit", option, tables, databaseName)
    const withUser = config.userId !== undefined
    return new AuditTimestampPlugin({
      ...config,
      createdAt: resolve("createdAt", config.createdAt, this.createdAt),
      updatedAt: resolve("updatedAt", config.updatedAt, this.updatedAt),
      ...(withUser
        ? {
            createdBy: resolve("createdBy", config.createdBy, this.createdBy),
            updatedBy: resolve("updatedBy", config.updatedBy, this.updatedBy),
          }
        : {}),
    })
  }

  /**
   * Resolve the current user id and emit it as a parameterised
   * expression. Returns `undefined` when no `userId` resolver was
   * configured or it returned undefined — callers short-circuit in
   * that case so the column is simply left unset.
   */
  private userIdExpr(): ExpressionNode | undefined {
    if (!this.getUserId) return undefined
    const binding = currentBinding()
    if (binding) binding.perCall = true
    const id = this.getUserId(currentContext())
    if (id === undefined) return undefined
    return param(0, id)
  }

  transformNode(node: ASTNode): ASTNode {
    switch (node.type) {
      case "insert":
        return this.transformInsert(node)
      case "update":
        return this.transformUpdate(node)
      case "merge":
        return this.transformMerge(node)
      default:
        return node
    }
  }

  forTables(tables: TableKeys): SumakPlugin {
    return new AuditTimestampPlugin(this.config, tables)
  }

  private isTargetTable(ref: TableRefNode): boolean {
    return this.tables.has(tableKey(ref, this.known ?? this.tables))
  }

  private transformInsert(node: InsertNode): InsertNode {
    if (!this.isTargetTable(node.table)) return node

    const now = fn("CURRENT_TIMESTAMP", [])
    const userId = this.userIdExpr()

    const stamps: [string, ExpressionNode][] = [
      [this.createdAt, now],
      [this.updatedAt, now],
    ]
    if (userId) stamps.push([this.createdBy, userId], [this.updatedBy, userId])
    const missing = stamps.filter(([column]) => !node.columns.includes(column))

    const columns = [...node.columns, ...missing.map(([column]) => column)]
    const values = node.values.map((row) => [...row, ...missing.map(([, value]) => value)])

    return { ...node, columns, values }
  }

  private transformUpdate(node: UpdateNode): UpdateNode {
    if (!this.isTargetTable(node.table)) return node

    const now = fn("CURRENT_TIMESTAMP", [])
    const userId = this.userIdExpr()
    const set = [...node.set]
    const stamp = (column: string, value: ExpressionNode): void => {
      if (!set.some((s) => s.column === column)) set.push({ column, value })
    }
    stamp(this.updatedAt, now)
    if (userId) stamp(this.updatedBy, userId)

    return { ...node, set }
  }

  /**
   * MERGE audit-stamping.
   *
   * - WHEN MATCHED UPDATE → append `updated_at = CURRENT_TIMESTAMP` to the set list.
   * - WHEN NOT MATCHED INSERT → append both `created_at`/`updated_at`
   *   columns and values to the insert tuple.
   * - WHEN NOT MATCHED BY SOURCE UPDATE → same treatment as WHEN MATCHED
   *   UPDATE: stamp `updated_at` (and `updated_by` if user id is known)
   *   on every target row that the branch will rewrite.
   * - WHEN MATCHED DELETE / WHEN NOT MATCHED BY SOURCE DELETE → unchanged
   *   (no rows written).
   */
  private transformMerge(node: MergeNode): MergeNode {
    if (!this.isTargetTable(node.target)) return node
    const now = fn("CURRENT_TIMESTAMP", [])
    const userId = this.userIdExpr()
    const whens = node.whens.map((w) => {
      if ((w.type === "matched" || w.type === "not_matched_by_source") && w.action === "update") {
        const existing = w.set ?? []
        const hasUpdated = existing.some((s) => s.column === this.updatedAt)
        const hasUpdatedBy = existing.some((s) => s.column === this.updatedBy)
        const additions: typeof existing = []
        if (!hasUpdated) additions.push({ column: this.updatedAt, value: now })
        if (userId && !hasUpdatedBy) {
          additions.push({ column: this.updatedBy, value: userId })
        }
        if (additions.length === 0) return w
        const patched: typeof w = { ...w, set: [...existing, ...additions] }
        return patched
      }
      if (w.type === "not_matched") {
        const missingCreated = !w.columns.includes(this.createdAt)
        const missingUpdated = !w.columns.includes(this.updatedAt)
        const missingCreatedBy = userId !== undefined && !w.columns.includes(this.createdBy)
        const missingUpdatedBy = userId !== undefined && !w.columns.includes(this.updatedBy)
        if (!missingCreated && !missingUpdated && !missingCreatedBy && !missingUpdatedBy) return w
        const extraCols: string[] = []
        const extraVals: typeof w.values = []
        if (missingCreated) {
          extraCols.push(this.createdAt)
          extraVals.push(now)
        }
        if (missingUpdated) {
          extraCols.push(this.updatedAt)
          extraVals.push(now)
        }
        if (missingCreatedBy && userId) {
          extraCols.push(this.createdBy)
          extraVals.push(userId)
        }
        if (missingUpdatedBy && userId) {
          extraCols.push(this.updatedBy)
          extraVals.push(userId)
        }
        const patched: MergeWhenNotMatched = {
          ...w,
          columns: [...w.columns, ...extraCols],
          values: [...w.values, ...extraVals],
        }
        return patched
      }
      return w
    })
    return { ...node, whens }
  }
}
