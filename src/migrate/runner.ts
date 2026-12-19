import type { AlterTableAction, DDLNode } from "../ast/ddl-nodes.ts"
import { compileDDL } from "../builder/ddl/db.ts"
import { FEATURES } from "../dialect/features.ts"
import {
  SumakError,
  UnsupportedDialectFeatureError,
  ConnectionNotSupportedError,
  InvalidMigrationPlanError,
  InvalidConfigError,
} from "../errors.ts"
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
   * When true (default), serialize concurrent `applyMigration` calls with a database lock held on
   * the connection that runs the migration, so two deploys racing on the same database don't
   * interleave DDL:
   *   - **pg**: `pg_advisory_xact_lock` right after BEGIN, released by COMMIT or ROLLBACK; with
   *     `transaction: false`, `pg_advisory_lock` / `pg_advisory_unlock` on one pinned connection.
   *   - **mysql**: `GET_LOCK` / `RELEASE_LOCK` on one pinned connection.
   *   - **mssql**: `sp_getapplock` owned by the transaction; with `transaction: false`, owned by
   *     the session of one pinned connection.
   *   - **sqlite**: the transaction's own `BEGIN IMMEDIATE`; `transaction: false` needs
   *     `lock: false` too, anything else throws SumakError.
   *
   * Pass `false` to skip the lock (e.g. when the caller owns lock coordination itself — a CI
   * system that gates deploys behind its own mutex).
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
  }).flatMap((node) => oneStatementEach(node, dialect))
  assertIndexableColumns(dialect, after)
  assertTypeChangesUnblocked(dialect, nodes, before)
  const steps = nodes.map((n) => compileDDL(db, n))
  const hasDestructiveSteps = nodes.some(isDestructive)
  return Object.freeze({ nodes, steps, hasDestructiveSteps })
}

/**
 * A step is one statement: some drivers take no more. SQLite and SQL Server allow one action per
 * ALTER TABLE, PostgreSQL a rename only on its own, and MySQL no rename next to a change that uses
 * the new name.
 */
function oneStatementEach(node: DDLNode, dialect: string): DDLNode[] {
  if (node.type !== "alter_table" || node.actions.length < 2) return [node]
  const groups: AlterTableAction[][] = []
  let open: AlterTableAction[] | undefined
  for (const action of node.actions) {
    const alone =
      dialect === "sqlite" ||
      dialect === "mssql" ||
      action.kind === "rename_column" ||
      action.kind === "rename_table"
    if (alone) {
      groups.push([action])
      open = undefined
    } else if (open === undefined) groups.push((open = [action]))
    else open.push(action)
  }
  return groups.map((actions) => ({ ...node, actions }))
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
        throw new InvalidMigrationPlanError(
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
        if (name === undefined) continue
        const builder = table.columns[name]
        if (!builder) continue
        const mapped = mapColumnType(dialect, builder._def.dataType, builder._def.dialectTypes, {
          ...(builder._def.oneOf === undefined ? {} : { oneOf: builder._def.oneOf }),
          ...(builder._def.enumName === undefined ? {} : { enumName: builder._def.enumName }),
        })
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

/** Refuse a `transaction` / `lock` combination the dialect cannot honour. */
export function assertRunOptions(
  db: MigrationDb,
  opts: Pick<MigrationOptions, "transaction" | "lock">,
): void {
  const dialect = db.dialectName()
  if (opts.transaction === true && !db.transactionalDdl()) {
    const name = dialect === "mysql" ? "MySQL" : dialect
    throw new InvalidConfigError(
      `${name} commits each DDL statement on its own; a migration cannot run in one transaction there. Remove transaction: true.`,
    )
  }
  if (dialect === "sqlite" && opts.transaction === false && (opts.lock ?? true)) {
    throw new InvalidConfigError(
      "SQLite has no migration lock apart from the transaction itself; a migration without a transaction cannot be locked. Pass --no-lock / lock: false as well, or keep the transaction.",
    )
  }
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
  assertRunOptions(db, opts)
  if (plan.steps.length === 0) {
    return { applied: 0, statements: [] }
  }
  if (!db.driverOrNull()) {
    throw new MigrationRequiresDriverError("applyMigration")
  }

  const dialect = db.dialectName()
  if (dialect === "sqlite") await assertSqliteConstraintSteps(db, plan.nodes)
  const useLock = (opts.lock ?? true) && acquireLockSql(dialect, LOCK_KEY) !== undefined
  const useTransaction = opts.transaction ?? db.transactionalDdl()
  const searchPath = searchPathStep(db, opts)

  const steps = (on: MigrationDb, transactional: boolean): Promise<ApplyResult> =>
    executeSteps(on, plan.steps, { transactional, dialect })

  if (useTransaction) {
    return db.transaction(async (tx) => {
      if (useLock)
        await tx.executeCompiledNoRows({ sql: transactionLockSql(dialect, LOCK_KEY), params: [] })
      if (searchPath) await tx.executeCompiledNoRows(searchPath)
      return steps(tx, true)
    })
  }
  if (!useLock && !searchPath) return steps(db, false)

  return pinned(db, async (conn) => {
    const run = async (): Promise<ApplyResult> => {
      if (!searchPath) return steps(conn, false)
      return around(conn, searchPath.sql, "RESET search_path", () => steps(conn, false))
    }
    return useLock ? sessionLock(conn, run) : run()
  })
}

const LOCK_KEY = "sumak-migrate"

function versionAtLeast(version: string, minimum: string): boolean {
  const have = version.split(".").map((n) => Number.parseInt(n, 10) || 0)
  const need = minimum.split(".").map((n) => Number.parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(have.length, need.length); i++) {
    const a = have[i] ?? 0
    const b = need[i] ?? 0
    if (a !== b) return a > b
  }
  return true
}

async function assertSqliteConstraintSteps(
  db: MigrationDb,
  nodes: readonly DDLNode[],
): Promise<void> {
  const uses = nodes.some(
    (n) =>
      n.type === "alter_table" &&
      n.actions.some((a) => a.kind === "add_constraint" || a.kind === "drop_constraint"),
  )
  const minimum = FEATURES.ALTER_TABLE_CONSTRAINTS.since.sqlite
  const driver = db.driverOrNull()
  if (!uses || driver === undefined) return
  const rows = (await driver.query("SELECT sqlite_version() AS version", [])) as {
    version: string
  }[]
  const version = String(rows[0]?.version ?? "")
  if (!versionAtLeast(version, minimum)) {
    throw new InvalidMigrationPlanError(
      `this migration adds or drops a constraint on an existing table, which SQLite does from ${minimum}; the database runs ${version}. Create the table anew, copy the rows and drop the old one.`,
    )
  }
}

async function pinned<T>(db: MigrationDb, fn: (conn: MigrationDb) => Promise<T>): Promise<T> {
  const driver = db.driverOrNull()
  if (driver && !driver.pin && driver.connection !== "single") {
    throw new ConnectionNotSupportedError(
      'this migration needs one connection for its lock or its search_path, and the driver cannot pin one; implement Driver.pin() or declare connection: "single", or pass lock: false',
    )
  }
  return db.connection(fn)
}

/** Hold the session-scoped migration lock of `conn`'s dialect around `fn`. */
async function sessionLock<T>(conn: MigrationDb, fn: () => Promise<T>): Promise<T> {
  const dialect = conn.dialectName()
  const acquire = acquireLockSql(dialect, LOCK_KEY)
  const release = releaseLockSql(dialect, LOCK_KEY)
  if (!acquire || !release) return fn()
  return around(conn, acquire, release, fn)
}

/** Send `before`, run `fn`, send `after` whatever the outcome; `fn`'s error wins over `after`'s. */
async function around<T>(
  conn: MigrationDb,
  before: string,
  after: string,
  fn: () => Promise<T>,
): Promise<T> {
  await conn.executeCompiledNoRows({ sql: before, params: [] })
  let result: T
  try {
    result = await fn()
  } catch (err) {
    await conn.executeCompiledNoRows({ sql: after, params: [] }).catch(() => {})
    throw err
  }
  await conn.executeCompiledNoRows({ sql: after, params: [] })
  return result
}

/**
 * Pin one connection, hold the session-scoped migration lock on it, and run `fn` with that
 * connection; everything `fn` sends reaches the connection that holds the lock.
 */
export async function withMigrationLock<Db extends MigrationDb, T>(
  db: Db,
  fn: (conn: Db) => Promise<T>,
): Promise<T> {
  if (acquireLockSql(db.dialectName(), LOCK_KEY) === undefined) return fn(db)
  // `connection()` hands back an instance of the same class as `db`.
  return pinned(db, (conn) => sessionLock(conn, () => fn(conn as Db)))
}

function searchPathStep(db: MigrationDb, opts: MigrationOptions): CompiledQuery | undefined {
  if (db.dialectName() !== "pg" || opts.searchPath === undefined || opts.searchPath === "public") {
    return undefined
  }
  const scope = db.transactionalDdl() && (opts.transaction ?? true) ? "LOCAL " : ""
  return { sql: `SET ${scope}search_path TO ${quoteIdentifier(opts.searchPath, "pg")}`, params: [] }
}

function transactionLockSql(dialect: string, key: string): string {
  return dialect === "mssql"
    ? `BEGIN EXEC sp_getapplock @Resource = ${escapeSqlString(key)}, @LockMode = 'Exclusive', @LockOwner = 'Transaction' END`
    : `SELECT pg_advisory_xact_lock(hashtext(${escapeSqlString(key)}))`
}

function acquireLockSql(dialect: string, key: string): string | undefined {
  switch (dialect) {
    case "pg":
      return `SELECT pg_advisory_lock(hashtext(${escapeSqlString(key)}))`
    case "mysql":
      return `SELECT GET_LOCK(${escapeSqlString(key)}, -1)`
    case "mssql":
      return `BEGIN EXEC sp_getapplock @Resource = ${escapeSqlString(key)}, @LockMode = 'Exclusive', @LockOwner = 'Session' END`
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
  readonly code = "SUMAK_MIGRATE_STEP_FAILED"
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
    super(`step ${args.index + 1}/${args.total} failed: ${args.sql}; ${tail}`, {
      cause: args.cause,
    })
    this.name = "MigrationStepError"
    this.index = args.index
    this.total = args.total
    this.sql = args.sql
    this.applied = [...args.applied]
    this.transactional = args.transactional
  }
}

/**
 * Thrown when a migration is requested but the sumak instance has no
 * driver. The schema-diff side (`planMigration` / `diffSchemas`) still
 * works driverless — only `applyMigration` / `runPlan` needs it.
 */
export class MigrationRequiresDriverError extends SumakError {
  readonly code = "SUMAK_MIGRATE_DRIVER_REQUIRED"
  constructor(operation: string) {
    super(
      `${operation} needs a driver — pass \`driver\` to \`sumak({ … , driver })\`.` +
        (operation === "readLiveSchema"
          ? ""
          : " Planning (planMigration / diffSchemas) still works without one."),
    )
    this.name = "MigrationRequiresDriverError"
  }
}
