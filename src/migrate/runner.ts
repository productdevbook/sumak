import type { DDLNode } from "../ast/ddl-nodes.ts"
import { compileDDL } from "../builder/ddl/db.ts"
import { SumakError, UnsupportedDialectFeatureError } from "../errors.ts"
import { mapColumnType } from "../printer/ddl-types.ts"
import type { CompiledQuery } from "../types.ts"
import { columnConstraintName } from "../utils/constraint-name.ts"
import { quoteIdentifier } from "../utils/identifier.ts"
import type { MigrationDb } from "./db.ts"
import type { DiffOptions, SchemaLike } from "./diff.ts"
import { diffSchemas, isDestructive, normalizeSchema, splitSchema } from "./diff.ts"

/**
 * A planned migration — the diff output, each DDL node compiled to
 * SQL once so callers can print a dry-run before `apply`.
 */
export interface MigrationPlan {
  /** The raw DDL nodes — useful if a caller wants to run its own printer. */
  readonly nodes: readonly DDLNode[]
  /** Compiled (sql, params) for each node, same order. */
  readonly steps: readonly CompiledQuery[]
  /** True iff a step is destructive by {@link isDestructive}: a drop, a truncate or a narrowed column type. */
  readonly hasDestructiveSteps: boolean
}

/**
 * Summary of a completed `apply()` call.
 */
export interface ApplyResult {
  /** Total number of statements successfully executed. */
  readonly applied: number
  /** SQL of every statement run, in order — useful for logs / audit. */
  readonly statements: readonly string[]
}

/**
 * Options for {@link planMigration} / {@link applyMigration}.
 */
export interface MigrationOptions extends DiffOptions {
  /**
   * When true, wrap the whole migration in a single transaction via
   * `db.transaction()`. Recommended — if any statement fails, everything
   * rolls back. Requires a driver. Defaults to true where DDL is transactional and to false on MySQL; an
   * explicit true on MySQL throws SumakError.
   */
  transaction?: boolean

  /**
   * When true (default), serialize concurrent `applyMigration` calls
   * via a session-scoped advisory lock so two deploys racing on the
   * same database don't interleave DDL. Implementation per dialect:
   *   - **pg**: `SELECT pg_advisory_lock(hashtext('sumak-migrate'))`
   *     with `pg_advisory_unlock` in finally.
   *   - **mysql**: `SELECT GET_LOCK('sumak-migrate', -1)` + RELEASE.
   *   - **mssql**: `sp_getapplock @Resource = 'sumak-migrate'` + sp_releaseapplock.
   *   - **sqlite**: no-op — SQLite's single-writer lock already
   *     serialises writes at the engine level.
   *
   * Pass `false` to skip the lock (e.g. when the caller owns lock
   * coordination itself — a CI system that gates deploys behind
   * its own mutex).
   */
  lock?: boolean

  /**
   * PostgreSQL schema the statements run in. The plan prints unqualified names, so a non-default
   * schema needs its `search_path` set first; the runner does that inside the transaction.
   */
  searchPath?: string
}

/**
 * Compute a migration plan: run the diff, compile every step to SQL,
 * return both so the caller can preview. No driver calls happen here.
 */
export function planMigration(
  db: MigrationDb,
  before: SchemaLike,
  after: SchemaLike,
  opts: MigrationOptions = {},
): MigrationPlan {
  const dialect = db.dialectName()
  const nodes = diffSchemas(before, after, {
    ...opts,
    columnConstraints: dialect !== "sqlite",
    dialect,
  })
  assertIndexableColumns(dialect, after)
  assertTypeChangesUnblocked(dialect, nodes, before)
  const steps = nodes.map((n) => compileDDL(db, n))
  const hasDestructiveSteps = nodes.some(isDestructive)
  return Object.freeze({ nodes, steps, hasDestructiveSteps })
}

function assertTypeChangesUnblocked(
  dialect: string,
  nodes: readonly DDLNode[],
  before: SchemaLike,
): void {
  if (dialect !== "mysql" && dialect !== "mssql") return
  const changed: [string, string][] = []
  const dropped = new Set<string>()
  for (const n of nodes) {
    if (n.type !== "alter_table") continue
    for (const a of n.actions) {
      if (a.kind === "alter_column" && a.set.type === "set_data_type") {
        changed.push([n.table.name, a.column])
      } else if (a.kind === "drop_constraint") dropped.add(`${n.table.name}.${a.name}`)
    }
  }
  if (changed.length === 0) return
  const tables = normalizeSchema(splitSchema(before).tables)
  for (const [table, column] of changed) {
    for (const [owner, t] of Object.entries(tables)) {
      const keys: { name?: string; columns: string[]; table: string; refColumns: string[] }[] = [
        ...(t.constraints?.foreignKeys ?? []).map((f) => ({
          ...(f.name === undefined ? {} : { name: f.name }),
          columns: [...f.columns],
          table: f.references.table,
          refColumns: [...f.references.columns],
        })),
        ...Object.entries(t.columns).flatMap(([c, b]) =>
          b._def.references
            ? [
                {
                  name: columnConstraintName(owner, c, "foreign_key"),
                  columns: [c],
                  table: b._def.references.table,
                  refColumns: [b._def.references.column],
                },
              ]
            : [],
        ),
      ]
      for (const k of keys) {
        const uses =
          (owner === table && k.columns.includes(column)) ||
          (k.table === table && k.refColumns.includes(column))
        if (!uses || (k.name !== undefined && dropped.has(`${owner}.${k.name}`))) continue
        throw new SumakError(
          `cannot change the type of "${table}"."${column}" on ${dialect}: foreign key ${k.name === undefined ? "" : `"${k.name}" `}on "${owner}" (${k.columns.join(", ")}) → "${k.table}" (${k.refColumns.join(", ")}) uses it, and ${dialect} does not alter a column that a foreign key uses. Drop the foreign key, change both columns, and add it again; no data is touched.`,
        )
      }
    }
  }
}

function assertIndexableColumns(dialect: string, after: SchemaLike): void {
  if (dialect !== "mysql" && dialect !== "mssql") return
  const tables = normalizeSchema(splitSchema(after).tables)
  for (const [tableName, table] of Object.entries(tables)) {
    for (const index of table.indexes ?? []) {
      for (const entry of index.columns) {
        const name = typeof entry === "string" ? entry : entry.column
        const builder = table.columns[name]
        if (!builder) continue
        const mapped = mapColumnType(dialect, builder._def.dataType)
        if (mapped.unkeyable) {
          throw new UnsupportedDialectFeatureError(
            dialect,
            `index "${index.name}" on "${tableName}"."${name}" of type ${mapped.type} (use varchar(n) for a column that is indexed)`,
          )
        }
      }
    }
  }
}

/**
 * Apply a migration: plan + execute.
 *
 * Execution happens inside a transaction by default (requires a
 * driver); if the driver or database doesn't support DDL transactions
 * (e.g. MySQL auto-commits most DDL), pass `transaction: false` and
 * handle rollback at the application level.
 */
export async function applyMigration(
  db: MigrationDb,
  before: SchemaLike,
  after: SchemaLike,
  opts: MigrationOptions = {},
): Promise<ApplyResult> {
  const plan = planMigration(db, before, after, opts)
  return runPlan(db, plan, opts)
}

/**
 * Execute an already-computed plan. Exposed separately so callers that
 * want to confirm a destructive plan with the user before running can
 * do so between `planMigration` and `runPlan`.
 */
export async function runPlan(
  db: MigrationDb,
  plan: MigrationPlan,
  opts: MigrationOptions = {},
): Promise<ApplyResult> {
  if (opts.transaction === true && !db.transactionalDdl()) {
    const name = db.dialectName() === "mysql" ? "MySQL" : db.dialectName()
    throw new SumakError(
      `${name} commits each DDL statement on its own; a migration cannot run in one transaction there. Remove transaction: true.`,
    )
  }
  if (plan.steps.length === 0) {
    return { applied: 0, statements: [] }
  }
  const driver = db.driverOrNull()
  if (!driver) {
    throw new MigrationRequiresDriverError()
  }

  const useLock = opts.lock ?? true

  const run = async (): Promise<ApplyResult> => {
    const useTransaction = opts.transaction ?? db.transactionalDdl()
    const searchPath = searchPathStep(db, opts)
    if (useTransaction && driver) {
      return db.transaction(async (tx) => {
        if (searchPath) await tx.executeCompiledNoRows(searchPath)
        return executeSteps(tx, plan.steps, { transactional: true, dialect: db.dialectName() })
      })
    }
    if (searchPath) await db.executeCompiledNoRows(searchPath)
    return executeSteps(db, plan.steps, { transactional: false, dialect: db.dialectName() })
  }

  if (!useLock) return run()
  return withMigrationLock(db, run)
}

/**
 * Acquire a dialect-appropriate session advisory lock, run `fn`,
 * release the lock in `finally`. Release on a locked-but-broken
 * session is best-effort — if the lock release fails the session's
 * termination will drop it anyway on all four dialects.
 */
export async function withMigrationLock<T>(db: MigrationDb, fn: () => Promise<T>): Promise<T> {
  const dialect = db.dialectName()
  const key = "sumak-migrate"
  const acquire = acquireLockSql(dialect, key)
  const release = releaseLockSql(dialect, key)
  if (!acquire) return fn()

  await db.executeCompiledNoRows({ sql: acquire, params: [] })
  try {
    return await fn()
  } finally {
    if (release) {
      try {
        await db.executeCompiledNoRows({ sql: release, params: [] })
      } catch {
        // Lock release is advisory; a broken session will drop it
        // on disconnect. Swallow so the original error (if any)
        // surfaces.
      }
    }
  }
}

function searchPathStep(db: MigrationDb, opts: MigrationOptions): CompiledQuery | undefined {
  if (db.dialectName() !== "pg" || opts.searchPath === undefined || opts.searchPath === "public") {
    return undefined
  }
  const scope = db.transactionalDdl() && (opts.transaction ?? true) ? "LOCAL " : ""
  return { sql: `SET ${scope}search_path TO ${quoteIdentifier(opts.searchPath, "pg")}`, params: [] }
}

function acquireLockSql(dialect: string, key: string): string | undefined {
  switch (dialect) {
    case "pg":
      return `SELECT pg_advisory_lock(hashtext(${escapeSqlString(key)}))`
    case "mysql":
      return `SELECT GET_LOCK(${escapeSqlString(key)}, -1)`
    case "mssql":
      return `BEGIN EXEC sp_getapplock @Resource = ${escapeSqlString(key)}, @LockMode = 'Exclusive', @LockOwner = 'Session' END`
    case "sqlite":
      // SQLite serialises writes at the engine level already — a
      // second writer waits on a file-level lock. No app-level
      // advisory primitive needed.
      return undefined
    default:
      return undefined
  }
}

function releaseLockSql(dialect: string, key: string): string | undefined {
  switch (dialect) {
    case "pg":
      return `SELECT pg_advisory_unlock(hashtext(${escapeSqlString(key)}))`
    case "mysql":
      return `SELECT RELEASE_LOCK(${escapeSqlString(key)})`
    case "mssql":
      return `BEGIN EXEC sp_releaseapplock @Resource = ${escapeSqlString(key)}, @LockOwner = 'Session' END`
    default:
      return undefined
  }
}

function escapeSqlString(s: string): string {
  // Minimal single-quote escape — the key is a compile-time literal
  // so this is defense in depth, not user-input sanitisation.
  return `'${s.replace(/'/g, "''")}'`
}

async function executeSteps(
  db: MigrationDb,
  steps: readonly CompiledQuery[],
  ctx: { transactional: boolean; dialect: string },
): Promise<ApplyResult> {
  const statements: string[] = []
  for (const [index, step] of steps.entries()) {
    try {
      await db.executeCompiledNoRows(step)
    } catch (cause) {
      throw new MigrationStepError({
        index,
        total: steps.length,
        sql: step.sql,
        applied: ctx.transactional ? [] : statements,
        transactional: ctx.transactional,
        dialect: ctx.dialect,
        cause,
      })
    }
    statements.push(step.sql)
  }
  return { applied: steps.length, statements }
}

/**
 * Thrown by `applyMigration` / `runPlan` when a step fails. `cause` is the driver's error,
 * unchanged. `index` is the zero-based position in `plan.steps`. `applied` lists the statements that
 * stay applied: none when the run was wrapped in a transaction (it was rolled back), every earlier
 * statement when it was not.
 */
export class MigrationStepError extends SumakError {
  readonly index: number
  readonly total: number
  readonly sql: string
  readonly applied: string[]
  readonly transactional: boolean

  constructor(args: {
    index: number
    total: number
    sql: string
    applied: readonly string[]
    transactional: boolean
    dialect: string
    cause: unknown
  }) {
    const n = args.applied.length
    const tail = args.transactional
      ? "rolled back, nothing from this migration stays applied"
      : n === 0
        ? "no earlier statement ran"
        : `${n} earlier statement${n === 1 ? "" : "s"} stay${n === 1 ? "s" : ""} applied because ${
            args.dialect === "mysql"
              ? "mysql DDL is not transactional"
              : "the migration ran without a transaction"
          }`
    super(`step ${args.index + 1}/${args.total} failed: ${args.sql}; ${tail}`)
    this.name = "MigrationStepError"
    this.index = args.index
    this.total = args.total
    this.sql = args.sql
    this.applied = [...args.applied]
    this.transactional = args.transactional
    this.cause = args.cause
  }
}

/**
 * Thrown when a migration is requested but the sumak instance has no
 * driver. The schema-diff side (`planMigration` / `diffSchemas`) still
 * works driverless — only `applyMigration` / `runPlan` needs it.
 */
export class MigrationRequiresDriverError extends SumakError {
  constructor() {
    super(
      "applyMigration needs a driver — pass `driver` to `sumak({ … , driver })`. " +
        "Planning (planMigration / diffSchemas) still works without one.",
    )
    this.name = "MigrationRequiresDriverError"
  }
}
