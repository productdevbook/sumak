import type { AlterTableAction, DDLNode } from "../ast/ddl-nodes.ts"
import { compileDDL } from "../builder/ddl/db.ts"
import { FEATURES, supportsFeature, unsupportedForm } from "../dialect/features.ts"
import {
  SumakError,
  ConnectionNotSupportedError,
  InvalidMigrationPlanError,
  InvalidConfigError,
} from "../errors.ts"
import { mapColumnType } from "../printer/ddl-types.ts"
import type { CompiledQuery } from "../types.ts"
import { quoteIdentifier, quoteTableRef } from "../utils/identifier.ts"
import { echo, cutSql } from "../utils/quote.ts"
import { assertDataFits } from "./data-checks.ts"
import type { MigrationDb } from "./db.ts"
import type { DiffOptions, SchemaLike } from "./diff.ts"
import { diffSchemas, isDestructive, normalizeSchema, splitSchema } from "./diff.ts"
import { liftKeys } from "./lift-keys.ts"
import {
  DEFAULT_LOCK_TIMEOUT_MS,
  hasAdvisoryLock,
  lockWaitValue,
  NO_LIMIT,
  readLockWait,
  releaseLock,
  setLockWait,
  sqliteSession,
  sqliteTransaction,
  takeLock,
} from "./lock.ts"
import type { MigrationLock } from "./lock.ts"
import { checkedRebuild, isRebuild, withoutForeignKeys } from "./run-rebuild.ts"
import type { SchemaSnapshot } from "./snapshot.ts"

/**
 * How a step of a plan is committed: `shared` runs in one transaction with its `shared`
 * neighbours, `own` in a transaction of its own that is committed before the next step, and
 * `none` outside any transaction.
 */
export type StepMode = "shared" | "own" | "none"

/**
 * A planned migration — the diff output, each DDL node compiled to
 * SQL once so callers can print a dry-run before `apply`.
 */
export interface MigrationPlan {
  /** The raw DDL nodes — useful if a caller wants to run its own printer. */
  readonly nodes: readonly DDLNode[]
  /** Compiled (sql, params) for each node, same order. */
  readonly steps: readonly CompiledQuery[]
  /**
   * The {@link StepMode} of each step, same order. `ALTER TYPE … ADD VALUE` is `own`, because
   * PostgreSQL refuses a new value until the transaction that added it has committed, and so is
   * `VALIDATE CONSTRAINT`, which reads the whole table. A `CONCURRENTLY` statement is `none`. On
   * MySQL and MariaDB, which commit every DDL statement, all steps are `none`. {@link runPlan}
   * commits each group before it starts the next.
   */
  readonly modes: readonly StepMode[]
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
   * When true, run the migration in transactions by the `modes` of its plan: one transaction for
   * everything, unless a step has to be committed before the next one. If a statement fails, its
   * transaction rolls back. Requires a driver. Defaults to true where DDL is transactional and to false on MySQL; an
   * explicit true on MySQL throws SumakError, and so does false for a plan that rebuilds a SQLite table.
   */
  transaction?: boolean

  /**
   * What keeps two migrations of one database from running at the same time.
   *
   * `"advisory"` (the default; `true` means the same) is a database lock on the connection that
   * runs the migration:
   *   - **pg**: `pg_try_advisory_xact_lock` right after BEGIN, asked again until it is free and
   *     released by COMMIT or ROLLBACK; with `transaction: false` or a plan of several transactions, `pg_try_advisory_lock` /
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
 * return both so the caller can preview. No driver calls happen here. `before` can be a snapshot
 * from `serializeSchema()`.
 */
export function planMigration(
  db: MigrationDb,
  before: SchemaLike | SchemaSnapshot,
  after: SchemaLike,
  opts: MigrationOptions = {},
): MigrationPlan {
  const dialect = db.dialectName()
  const planned = diffSchemas(before, after, {
    ...opts,
    dialect: db.dialect ?? dialect,
    ...(dialect === "sqlite"
      ? { alterConstraints: supportsFeature(db.dialect ?? dialect, "ALTER_TABLE_CONSTRAINTS") }
      : {}),
  }).flatMap((node) => oneStatementEach(node, dialect))
  assertIndexableColumns(dialect, after)
  const nodes =
    dialect === "mysql" || dialect === "mssql"
      ? liftKeys(
          dialect,
          planned,
          normalizeSchema(splitSchema(before).tables),
          normalizeSchema(splitSchema(after).tables),
        )
      : planned
  const steps = nodes.map((n) => compileDDL(db, n))
  const hasDestructiveSteps = nodes.some(isDestructive)
  const modes = nodes.map((n): StepMode => {
    if (!db.transactionalDdl() || isConcurrent(n)) return "none"
    return n.type === "alter_type_add_value" || isValidation(n) ? "own" : "shared"
  })
  return Object.freeze({ nodes, steps, modes, hasDestructiveSteps })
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
      action.kind === "rename_table" ||
      action.kind === "attach_partition" ||
      action.kind === "detach_partition"
    if (alone) {
      groups.push([action])
      open = undefined
    } else if (open === undefined) groups.push((open = [action]))
    else open.push(action)
  }
  return groups.map((actions) => ({ ...node, actions }))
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
          throw unsupportedForm(
            dialect,
            `index "${index.name}" on "${tableName}"."${name}" of type ${mapped.type} (use varchar(n) for a column that is indexed)`,
            ["pg", "sqlite"],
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
  before: SchemaLike | SchemaSnapshot,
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
    `${option} takes a whole number of milliseconds from ${min} to ${MAX_TIMEOUT_MS}, got ${echo(value)}`,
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
 * do so between `planMigration` and `runPlan`. Before the first statement it reads whether the
 * rows allow the plan, and throws {@link MigrationWouldFailError} when a column that becomes NOT
 * NULL has a NULL or a new unique key has duplicates.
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

  if (db.dialectName() === "sqlite" && opts.transaction === false && plan.nodes.some(isRebuild)) {
    throw new InvalidConfigError(
      "this migration rebuilds a SQLite table, and only the transaction undoes a rebuild that fails half way. Remove transaction: false.",
    )
  }
  if (db.dialectName() === "sqlite") await assertSqliteConstraintSteps(db, plan.nodes)
  await assertDataFits(db, plan.nodes, opts.searchPath)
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
  const total = plan.steps.length
  const rebuilds = db.dialectName() === "sqlite" && plan.nodes.some(isRebuild)
  const runGroup = (
    on: MigrationDb,
    group: StepGroup,
    takesLock: boolean,
    committed: readonly string[],
  ): Promise<ApplyResult> => {
    if (group.mode === "none") {
      return outsideTransaction(on, opts, takesLock, (conn, pause) =>
        executeSteps(conn, group, { transactional: false, total, committed, pause }),
      )
    }
    return insideTransaction(on, opts, { locked: takesLock, rebuilds }, (tx) => {
      const steps = (beforeStep?: BeforeStep): Promise<ApplyResult> =>
        executeSteps(tx, group, { transactional: true, total, committed, beforeStep })
      return rebuilds ? checkedRebuild(tx, plan, steps) : steps()
    })
  }
  const groups: StepGroup[] =
    (opts.transaction ?? db.transactionalDdl())
      ? stepGroups(plan)
      : [{ mode: "none", steps: plan.steps, nodes: plan.nodes }]
  if (groups.length === 1) return runGroup(db, groups[0]!, locked, [])
  const each = async (on: MigrationDb): Promise<ApplyResult> => {
    const statements: string[] = []
    for (const group of groups) {
      const done = await runGroup(on, group, false, [...statements])
      statements.push(...done.statements)
    }
    return { applied: statements.length, statements }
  }
  if (!locked) return each(db)
  const lockTimeoutMs = opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
  return pinned(db, (conn) => sessionLock(conn, lockTimeoutMs, () => each(conn)))
}

type RunScope = Pick<MigrationOptions, "lockTimeoutMs" | "ddlLockTimeoutMs" | "searchPath">

/**
 * Run `fn` in one transaction that has the lock, the lock wait and the `search_path` of a
 * migration. `rebuilds` turns `foreign_keys` off around it, which SQLite ignores inside one.
 *
 * @internal
 */
export async function insideTransaction<T>(
  db: MigrationDb,
  scope: RunScope,
  how: { readonly locked: boolean; readonly rebuilds: boolean },
  fn: (tx: MigrationDb) => Promise<T>,
): Promise<T> {
  const dialect = db.dialectName()
  const { ddlLockTimeoutMs } = scope
  const { locked, rebuilds } = how
  const lockTimeoutMs = scope.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
  const searchPath = searchPathOf(db, scope)
  const whole = async (tx: MigrationDb): Promise<T> => {
    if (locked) await takeLock(tx, "transaction", lockTimeoutMs)
    const limited = dialect === "pg" && ddlLockTimeoutMs !== undefined
    const before = limited ? await readLockWait(tx) : undefined
    if (limited) {
      await send(tx, `SET LOCAL lock_timeout = '${lockWaitValue(dialect, ddlLockTimeoutMs)}'`)
    }
    if (searchPath) await send(tx, `SET LOCAL search_path TO ${searchPath}`)
    const result = await fn(tx)
    // In a caller's transaction this one is a savepoint, and SET LOCAL outlives its release.
    if (before !== undefined) await send(tx, `SET LOCAL lock_timeout = '${before}'`)
    return result
  }
  // A driver with its own transaction() keeps its own busy timeout unless one is asked for.
  const waits = scope.lockTimeoutMs !== undefined || ddlLockTimeoutMs !== undefined
  const limits = { lockTimeoutMs: locked ? lockTimeoutMs : undefined, ddlLockTimeoutMs }
  const sqliteWaits = dialect === "sqlite" && (waits || (locked && sendsBegin(db)))
  const begin = (conn: MigrationDb): Promise<T> =>
    sqliteWaits ? sqliteTransaction(conn, limits, whole) : conn.transaction(whole)
  if (rebuilds) return pinned(db, (conn) => withoutForeignKeys(conn, () => begin(conn)))
  if (sqliteWaits) return pinned(db, begin)
  if (dialect === "mssql" && ddlLockTimeoutMs !== undefined) {
    return pinned(db, (conn) =>
      withDdlLockWait(conn, ddlLockTimeoutMs, () => conn.transaction(whole)),
    )
  }
  return db.transaction(whole)
}

/**
 * {@link insideTransaction} for statements that run without a transaction: the lock and the
 * settings are those of the session.
 *
 * @internal
 */
export async function outsideTransaction<T>(
  db: MigrationDb,
  scope: RunScope,
  locked: boolean,
  fn: (conn: MigrationDb, pause?: LockWaitPause) => Promise<T>,
): Promise<T> {
  const { ddlLockTimeoutMs } = scope
  const searchPath = searchPathOf(db, scope)
  const advisory = locked && hasAdvisoryLock(db.dialectName())
  if (!advisory && !searchPath && ddlLockTimeoutMs === undefined) return fn(db)
  return pinned(db, async (conn) => {
    const withPath = (pause?: LockWaitPause): Promise<T> => {
      if (!searchPath) return fn(conn, pause)
      return around(
        () => send(conn, `SET search_path TO ${searchPath}`),
        () => send(conn, "RESET search_path"),
        () => fn(conn, pause),
      )
    }
    const run = (): Promise<T> =>
      ddlLockTimeoutMs === undefined
        ? withPath()
        : withDdlLockWait(conn, ddlLockTimeoutMs, withPath)
    return advisory ? sessionLock(conn, scope.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS, run) : run()
  })
}

export interface StepGroup {
  readonly mode: StepMode
  readonly steps: readonly CompiledQuery[]
  readonly nodes: readonly DDLNode[]
}

/**
 * What a plan commits together: neighbouring `shared` steps are one transaction, an `own` step is
 * a transaction of its own, and neighbouring `none` steps run in a row without one.
 *
 * @internal
 */
export function stepGroups(plan: MigrationPlan): StepGroup[] {
  const groups: { mode: StepMode; steps: CompiledQuery[]; nodes: DDLNode[] }[] = []
  plan.steps.forEach((step, i) => {
    const mode = plan.modes?.[i] ?? "shared"
    let open = groups.at(-1)
    if (open === undefined || mode === "own" || open.mode !== mode) {
      open = { mode, steps: [], nodes: [] }
      groups.push(open)
    }
    open.steps.push(step)
    open.nodes.push(plan.nodes[i]!)
  })
  return groups
}

/** Runs before a step and can hand back the statement to send in its place. */
type BeforeStep = (index: number) => Promise<CompiledQuery | undefined>

/** Runs one statement with the wait the session had before. */
export type LockWaitPause = (step: () => Promise<void>) => Promise<void>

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

/** @internal */
export function isCustom(lock: MigrationOptions["lock"]): lock is MigrationLock {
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
      n.actions.some(
        (a) =>
          a.kind === "add_constraint" ||
          a.kind === "drop_constraint" ||
          (a.kind === "alter_column" &&
            (a.set.type === "set_not_null" || a.set.type === "drop_not_null")),
      ),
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
      `this migration alters a constraint of an existing table in place, which SQLite does from ${minimum}; the database runs ${version}. Pass its version to sqliteDialect({ version }), and the plan rebuilds the table instead.`,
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

/** @internal */
export async function pinned<T>(
  db: MigrationDb,
  fn: (conn: MigrationDb) => Promise<T>,
): Promise<T> {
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
  await conn.executeCompiledNoRows({ sql, params: [] }, NO_LIMIT)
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

function searchPathOf(db: MigrationDb, scope: RunScope): string | undefined {
  const { searchPath } = scope
  if (db.dialectName() !== "pg" || searchPath === undefined || searchPath === "public") {
    return undefined
  }
  return quoteIdentifier(searchPath, "pg")
}

async function executeSteps(
  db: MigrationDb,
  group: StepGroup,
  ctx: {
    transactional: boolean
    /** Steps of the whole plan. */
    total: number
    /** Statements of the groups that were committed before this one. */
    committed?: readonly string[]
    pause?: LockWaitPause | undefined
    beforeStep?: BeforeStep | undefined
  },
): Promise<ApplyResult> {
  const { steps, nodes } = group
  const committed = ctx.committed ?? []
  const statements: string[] = []
  for (const [index, planned] of steps.entries()) {
    const step = (await ctx.beforeStep?.(index)) ?? planned
    const run = async (): Promise<void> => {
      try {
        await db.executeCompiledNoRows(step, NO_LIMIT)
      } catch (cause) {
        const invalidIndexes = ctx.transactional ? [] : await invalidIndexesAfter(db, step.sql)
        throw new MigrationStepError({
          invalidIndexes,
          index: committed.length + index,
          total: ctx.total,
          sql: step.sql,
          applied: ctx.transactional ? committed : [...committed, ...statements],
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

function isValidation(node: DDLNode): boolean {
  return node.type === "alter_table" && node.actions.some((a) => a.kind === "validate_constraint")
}

/** PostgreSQL cancels a `CONCURRENTLY` build that waits longer than `lock_timeout` and leaves an invalid index. */
function isConcurrent(node: DDLNode | undefined): boolean {
  return node !== undefined && "concurrently" in node && node.concurrently === true
}

const NAME = String.raw`(?:"(?:[^"]|"")+"|[\w$\u0080-\uFFFF]+)`
const CONCURRENT_BUILD = new RegExp(
  String.raw`\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+(?:IF\s+NOT\s+EXISTS\s+)?(${NAME})\s+ON\s+(?:ONLY\s+)?(${NAME}(?:\s*\.\s*${NAME})*)`,
  "i",
)

/**
 * The index a failed `CREATE INDEX CONCURRENTLY` left invalid, quoted; empty when it left none. Other
 * invalid indexes of the database are not named, nor is one another session is still building.
 *
 * @internal
 */
export async function invalidIndexesAfter(db: MigrationDb, sql: string): Promise<string[]> {
  const build = db.dialectName() === "pg" ? CONCURRENT_BUILD.exec(sql) : null
  if (build === null) return []
  try {
    const rows = await db.driverOrNull()!.query(
      `SELECT c.relname AS name, CASE WHEN pg_table_is_visible(c.oid) THEN NULL ELSE n.nspname END AS namespace
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE NOT i.indisvalid AND c.relkind = 'i'
          AND c.relname = (parse_ident($1::text))[1] AND i.indrelid = to_regclass($2::text)
          AND NOT EXISTS (SELECT 1 FROM pg_stat_progress_create_index p WHERE p.index_relid = c.oid)`,
      [build[1], build[2]],
    )
    return rows.map((r) =>
      quoteTableRef(String(r.name), "pg", r.namespace === null ? undefined : String(r.namespace)),
    )
  } catch {
    // The failure of the build is what the caller has to see, also when its connection is gone.
    return []
  }
}

/**
 * Thrown by `applyMigration` / `runPlan` when a step fails. `cause` is what the statement rejected
 * with: a `DbError`, whose own `cause` is the client's error. `index` is the zero-based position in
 * `plan.steps`, or in the statements of `file` when a migration file failed. `applied` lists the
 * statements that stay applied: none when the run was wrapped in a transaction (it was rolled back),
 * those of the groups committed before when the plan has several, every earlier statement without one.
 */
export class MigrationStepError extends SumakError {
  readonly code = "SUMAK_MIGRATE_STEP_FAILED"
  readonly index: number
  readonly total: number
  readonly sql: string
  readonly applied: string[]
  readonly transactional: boolean
  /** The migration file whose statement failed; absent when a plan ran. */
  declare readonly file?: string
  /**
   * After a failed PostgreSQL `CREATE INDEX CONCURRENTLY`: the index it left INVALID, quoted. Drop it
   * before the migration runs again, or its name is taken.
   *
   * @example
   * error.invalidIndexes // ['"users_email_idx"']
   * // DROP INDEX CONCURRENTLY "users_email_idx"
   */
  declare readonly invalidIndexes?: readonly string[]

  constructor(args: {
    index: number
    total: number
    sql: string
    applied: readonly string[]
    transactional: boolean
    dialect: string
    cause: unknown
    file?: string
    invalidIndexes?: readonly string[]
  }) {
    const n = args.applied.length
    const count = `${n} earlier statement${n === 1 ? "" : "s"} stay${n === 1 ? "s" : ""} applied because`
    const tail = args.transactional
      ? n === 0
        ? "rolled back, nothing from this migration stays applied"
        : `rolled back; ${count} ${n === 1 ? "it was" : "they were"} committed before this transaction`
      : n === 0
        ? "no earlier statement ran"
        : `${count} ${
            args.dialect === "mysql"
              ? "mysql DDL is not transactional"
              : "the migration ran without a transaction"
          }`
    const where = args.file === undefined ? "" : ` of ${args.file}`
    const invalid = args.invalidIndexes ?? []
    const drops =
      invalid.length === 0
        ? ""
        : `; ${invalid.map((name) => `DROP INDEX CONCURRENTLY ${name}`).join("; ")} before running again, ${invalid.length === 1 ? "the index is" : "the indexes are"} INVALID`
    super(
      `step ${args.index + 1}/${args.total}${where} failed: ${cutSql(args.sql)}; ${tail}${drops}`,
      { cause: args.cause },
    )
    this.name = "MigrationStepError"
    this.index = args.index
    this.total = args.total
    this.sql = args.sql
    this.applied = [...args.applied]
    this.transactional = args.transactional
    if (args.file !== undefined) this.file = args.file
    if (invalid.length > 0) this.invalidIndexes = [...invalid]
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
