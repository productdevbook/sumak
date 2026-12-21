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
import {
  DEFAULT_LOCK_TIMEOUT_MS,
  hasAdvisoryLock,
  lockWaitValue,
  readLockWait,
  releaseLock,
  setLockWait,
  sqliteSession,
  sqliteTransaction,
  takeLock,
} from "./lock.ts"
import type { MigrationLock } from "./lock.ts"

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
   * What keeps two migrations of one database from running at the same time.
   *
   * `"advisory"` (the default; `true` means the same) is a database lock on the connection that
   * runs the migration:
   *   - **pg**: `pg_try_advisory_xact_lock` right after BEGIN, asked again until it is free and
   *     released by COMMIT or ROLLBACK; with `transaction: false`, `pg_try_advisory_lock` /
   *     `pg_advisory_unlock` on one pinned connection.
   *   - **mysql**: `GET_LOCK` / `RELEASE_LOCK` on one pinned connection.
   *   - **mssql**: `sp_getapplock` owned by the transaction; with `transaction: false`, owned by
   *     the session of one pinned connection.
   *   - **sqlite**: the transaction's own `BEGIN IMMEDIATE`; `transaction: false` needs
   *     `lock: false` or a lock of your own, anything else throws SumakError.
   *
   * A {@link MigrationLock} is a lock of your own, taken once on a pinned connection around the
   * whole run. `false` takes no lock, for a caller that already makes sure only one runs.
   *
   * A lock or setting of a session does not work behind a transaction pooler (PgBouncer with
   * `pool_mode = transaction`): there, `transaction: false` needs a direct connection.
   */
  lock?: boolean | "advisory" | MigrationLock

  /**
   * How long to wait for the `"advisory"` lock, in milliseconds; then the run throws
   * {@link MigrationLockTimeoutError} and nothing was applied. 0 does not wait. MySQL waits whole
   * seconds, rounded up. Default: 30000; a SQLite driver with its own `transaction()` keeps its
   * own wait unless this is set. Throws with `lock: false` and with a lock of your own,
   * which have no wait it could limit.
   *
   * ```ts
   * import { applyMigration } from "sumak/migrate"
   *
   * await applyMigration(db, before, after, { lockTimeoutMs: 60_000, ddlLockTimeoutMs: 5_000 })
   * ```
   */
  lockTimeoutMs?: number

  /**
   * How long one statement waits for a table lock, in milliseconds, so a blocked `ALTER TABLE`
   * does not hold up every query queued behind it. A statement that waits longer fails with
   * {@link MigrationStepError}. Sent as `lock_timeout` (pg), `lock_wait_timeout` in whole seconds,
   * rounded up (mysql), `LOCK_TIMEOUT` (mssql) or `busy_timeout` (sqlite), and put back afterwards.
   * Not applied to a `CONCURRENTLY` statement, which PostgreSQL would cancel half done. No default:
   * the session's own setting stays.
   */
  ddlLockTimeoutMs?: number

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

const MAX_TIMEOUT_MS = 2_147_483_647

function assertTimeout(option: string, value: number | undefined, min: number): void {
  if (value === undefined) return
  if (Number.isInteger(value) && value >= min && value <= MAX_TIMEOUT_MS) return
  throw new InvalidConfigError(
    `${option} takes a whole number of milliseconds from ${min} to ${MAX_TIMEOUT_MS}, got ${String(value)}`,
    option,
  )
}

/** Refuse run options the dialect or each other cannot honour. */
export function assertRunOptions(
  db: MigrationDb,
  opts: Pick<MigrationOptions, "transaction" | "lock" | "lockTimeoutMs" | "ddlLockTimeoutMs">,
): void {
  const dialect = db.dialectName()
  const { lock } = opts
  if (lock !== undefined && typeof lock !== "boolean" && lock !== "advisory" && !isCustom(lock)) {
    throw new InvalidConfigError('lock takes "advisory", false or { acquire, release }', "lock")
  }
  assertTimeout("lockTimeoutMs", opts.lockTimeoutMs, 0)
  assertTimeout("ddlLockTimeoutMs", opts.ddlLockTimeoutMs, 1)
  if (opts.lockTimeoutMs !== undefined && (lock === false || isCustom(lock))) {
    throw new InvalidConfigError(
      'lockTimeoutMs limits the wait for the "advisory" lock; remove it with lock: false or a lock of your own',
      "lockTimeoutMs",
    )
  }
  if (opts.transaction === true && !db.transactionalDdl()) {
    const name = dialect === "mysql" ? "MySQL" : dialect
    throw new InvalidConfigError(
      `${name} commits each DDL statement on its own; a migration cannot run in one transaction there. Remove transaction: true.`,
    )
  }
  if (dialect === "sqlite" && opts.transaction === false && (lock ?? true) && !isCustom(lock)) {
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

  if (db.dialectName() === "sqlite") await assertSqliteConstraintSteps(db, plan.nodes)
  const { lock } = opts
  if (isCustom(lock)) {
    return pinned(db, (conn) => customLock(conn, lock, () => runSteps(conn, plan, opts, false)))
  }
  return runSteps(db, plan, opts, lock !== false)
}

async function runSteps(
  db: MigrationDb,
  plan: MigrationPlan,
  opts: MigrationOptions,
  locked: boolean,
): Promise<ApplyResult> {
  const dialect = db.dialectName()
  const { ddlLockTimeoutMs } = opts
  const lockTimeoutMs = opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
  const searchPath = searchPathStep(db, opts)

  if (opts.transaction ?? db.transactionalDdl()) {
    const inTransaction = async (tx: MigrationDb): Promise<ApplyResult> => {
      if (locked) await takeLock(tx, "transaction", lockTimeoutMs)
      const limited = dialect === "pg" && ddlLockTimeoutMs !== undefined
      const before = limited ? await readLockWait(tx) : undefined
      if (limited) {
        await send(tx, `SET LOCAL lock_timeout = '${lockWaitValue(dialect, ddlLockTimeoutMs)}'`)
      }
      if (searchPath) await tx.executeCompiledNoRows(searchPath)
      const result = await executeSteps(tx, plan, { transactional: true })
      // In a caller's transaction this one is a savepoint, and SET LOCAL outlives its release.
      if (before !== undefined) await send(tx, `SET LOCAL lock_timeout = '${before}'`)
      return result
    }
    // A driver with its own transaction() keeps its own busy timeout unless one is asked for.
    const waits = opts.lockTimeoutMs !== undefined || ddlLockTimeoutMs !== undefined
    if (dialect === "sqlite" && (waits || (locked && sendsBegin(db)))) {
      const limits = { lockTimeoutMs: locked ? lockTimeoutMs : undefined, ddlLockTimeoutMs }
      return pinned(db, (conn) => sqliteTransaction(conn, limits, inTransaction))
    }
    if (dialect === "mssql" && ddlLockTimeoutMs !== undefined) {
      return pinned(db, (conn) =>
        withDdlLockWait(conn, ddlLockTimeoutMs, () => conn.transaction(inTransaction)),
      )
    }
    return db.transaction(inTransaction)
  }

  const advisory = locked && hasAdvisoryLock(dialect)
  if (!advisory && !searchPath && ddlLockTimeoutMs === undefined) {
    return executeSteps(db, plan, { transactional: false })
  }
  return pinned(db, async (conn) => {
    const withPath = (pause?: LockWaitPause): Promise<ApplyResult> => {
      const steps = (): Promise<ApplyResult> =>
        executeSteps(conn, plan, { transactional: false, pause })
      if (!searchPath) return steps()
      return around(
        () => send(conn, searchPath.sql),
        () => send(conn, "RESET search_path"),
        steps,
      )
    }
    const run = (): Promise<ApplyResult> =>
      ddlLockTimeoutMs === undefined
        ? withPath()
        : withDdlLockWait(conn, ddlLockTimeoutMs, withPath)
    return advisory ? sessionLock(conn, lockTimeoutMs, run) : run()
  })
}

/** Runs one statement with the wait the session had before. */
type LockWaitPause = (step: () => Promise<void>) => Promise<void>

/** Limit how long a statement of `conn` waits for a table lock while `fn` runs. */
async function withDdlLockWait<T>(
  conn: MigrationDb,
  ms: number,
  fn: (pause: LockWaitPause) => Promise<T>,
): Promise<T> {
  const before = await readLockWait(conn)
  const limited = lockWaitValue(conn.dialectName(), ms)
  const limit = (): Promise<void> => setLockWait(conn, limited)
  const restore = (): Promise<void> => setLockWait(conn, before)
  return around(limit, restore, () => fn((step) => around(restore, limit, step)))
}

function isCustom(lock: MigrationOptions["lock"]): lock is MigrationLock {
  return (
    typeof lock === "object" &&
    lock !== null &&
    typeof lock.acquire === "function" &&
    typeof lock.release === "function"
  )
}

function customLock<T>(conn: MigrationDb, lock: MigrationLock, fn: () => Promise<T>): Promise<T> {
  const driver = conn.driverOrNull()!
  return around(
    async () => void (await lock.acquire(driver)),
    async () => void (await lock.release(driver)),
    fn,
  )
}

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

function canPin(db: MigrationDb): boolean {
  const driver = db.driverOrNull()
  return !driver || driver.pin !== undefined || driver.connection === "single"
}

/** Whether sumak sends BEGIN to the driver itself, so a pinned connection begins the same way. */
function sendsBegin(db: MigrationDb): boolean {
  return canPin(db) && db.driverOrNull()?.transaction === undefined
}

async function pinned<T>(db: MigrationDb, fn: (conn: MigrationDb) => Promise<T>): Promise<T> {
  if (!canPin(db)) {
    throw new ConnectionNotSupportedError(
      'this migration needs one connection for its lock, its timeouts or its search_path, and the driver cannot pin one; implement Driver.pin() or declare connection: "single", or pass lock: false',
    )
  }
  return db.connection(fn)
}

/** Hold the session-scoped migration lock of `conn`'s dialect around `fn`. */
function sessionLock<T>(conn: MigrationDb, timeoutMs: number, fn: () => Promise<T>): Promise<T> {
  return around(
    () => takeLock(conn, "session", timeoutMs),
    () => releaseLock(conn),
    fn,
  )
}

async function send(conn: MigrationDb, sql: string): Promise<void> {
  await conn.executeCompiledNoRows({ sql, params: [] })
}

/** Run `before`, `fn`, then `after` whatever the outcome; `fn`'s error wins over `after`'s. */
async function around<T>(
  before: () => Promise<void>,
  after: () => Promise<void>,
  fn: () => Promise<T>,
): Promise<T> {
  await before()
  let result: T
  try {
    result = await fn()
  } catch (err) {
    await after().catch(() => {})
    throw err
  }
  await after()
  return result
}

/**
 * Pin one connection, hold the lock `opts` ask for on it, and run `fn` with that connection;
 * everything `fn` sends reaches the connection that holds the lock. `left` is what `fn` passes on
 * to {@link runPlan}: SQLite has no lock apart from the transaction, so there the run takes it.
 */
export async function withMigrationLock<Db extends MigrationDb, T>(
  db: Db,
  fn: (conn: Db, left: LockOptions) => Promise<T>,
  opts: LockOptions = {},
): Promise<T> {
  const { lock } = opts
  // `connection()` hands back an instance of the same class as `db`.
  const run = (conn: MigrationDb): Promise<T> => fn(conn as Db, { lock: false })
  if (isCustom(lock)) return pinned(db, (conn) => customLock(conn, lock, () => run(conn)))
  if (lock === false) return fn(db, { lock })
  const timeoutMs = opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
  if (!hasAdvisoryLock(db.dialectName())) {
    if (opts.lockTimeoutMs === undefined && !sendsBegin(db)) return fn(db, opts)
    return pinned(db, (conn) => sqliteSession(conn, timeoutMs, () => fn(conn as Db, opts)))
  }
  return pinned(db, (conn) => sessionLock(conn, timeoutMs, () => run(conn)))
}

type LockOptions = Pick<MigrationOptions, "lock" | "lockTimeoutMs">

function searchPathStep(db: MigrationDb, opts: MigrationOptions): CompiledQuery | undefined {
  if (db.dialectName() !== "pg" || opts.searchPath === undefined || opts.searchPath === "public") {
    return undefined
  }
  const scope = db.transactionalDdl() && (opts.transaction ?? true) ? "LOCAL " : ""
  return { sql: `SET ${scope}search_path TO ${quoteIdentifier(opts.searchPath, "pg")}`, params: [] }
}

async function executeSteps(
  db: MigrationDb,
  plan: MigrationPlan,
  ctx: { transactional: boolean; pause?: LockWaitPause | undefined },
): Promise<ApplyResult> {
  const { steps, nodes } = plan
  const statements: string[] = []
  for (const [index, step] of steps.entries()) {
    const run = async (): Promise<void> => {
      try {
        await db.executeCompiledNoRows(step)
      } catch (cause) {
        throw new MigrationStepError({
          index,
          total: steps.length,
          sql: step.sql,
          applied: ctx.transactional ? [] : statements,
          transactional: ctx.transactional,
          dialect: db.dialectName(),
          cause,
        })
      }
    }
    await (ctx.pause && isConcurrent(nodes[index]) ? ctx.pause(run) : run())
    statements.push(step.sql)
  }
  return { applied: steps.length, statements }
}

/** PostgreSQL cancels a `CONCURRENTLY` build that waits longer than `lock_timeout` and leaves an invalid index. */
function isConcurrent(node: DDLNode | undefined): boolean {
  return node !== undefined && "concurrently" in node && node.concurrently === true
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
