import { runQuery } from "../driver/execute.ts"
import type { Driver } from "../driver/types.ts"
import { DbError, SumakError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import type { MigrationDb } from "./db.ts"

const LOCK_KEY = "sumak-migrate"
export const DEFAULT_LOCK_TIMEOUT_MS = 30_000
// The mssql package gives up on a request after 15 s, so a longer wait is several requests.
const MSSQL_WAIT_MS = 10_000
/** `defaults.timeoutMs` is for queries; DDL and waiting for the lock can take far longer. */
export const NO_LIMIT = { timeoutMs: 0 }

/**
 * A lock of your own for {@link MigrationOptions.lock}: `acquire` runs once before the migration
 * and `release` once after it, also when the migration failed. `conn` is the connection the
 * migration runs on. When `acquire` rejects, nothing runs and `release` is not called.
 *
 * ```ts
 * import { applyMigration } from "sumak/migrate"
 * import type { MigrationLock } from "sumak/migrate"
 *
 * const lock: MigrationLock = {
 *   acquire: (conn) => conn.query("SELECT pg_advisory_lock($1)", [42]),
 *   release: (conn) => conn.query("SELECT pg_advisory_unlock($1)", [42]),
 * }
 * await applyMigration(db, before, after, { lock })
 * ```
 */
export interface MigrationLock {
  acquire(conn: Driver): Promise<unknown> | void
  release(conn: Driver): Promise<unknown> | void
}

/** Who gives the migration lock back: the end of the transaction, or an explicit release. */
export type LockOwner = "transaction" | "session"

/**
 * The migration lock was not obtained in time: another migration holds it. Nothing was applied.
 * `cause` is set when the database answered something else than a timeout.
 *
 * ```ts
 * import { applyMigration, MigrationLockTimeoutError } from "sumak/migrate"
 *
 * try {
 *   await applyMigration(db, before, after)
 * } catch (error) {
 *   if (error instanceof MigrationLockTimeoutError) console.error(error.key, error.timeoutMs)
 *   throw error
 * }
 * ```
 */
export class MigrationLockTimeoutError extends SumakError {
  readonly code = "SUMAK_MIGRATE_LOCK_TIMEOUT"
  /** The name of the lock. */
  readonly key: string
  readonly timeoutMs: number
  constructor(args: { key: string; timeoutMs: number; cause?: unknown }) {
    super(
      `could not take the migration lock "${args.key}" within ${args.timeoutMs} ms`,
      args.cause === undefined ? undefined : { cause: args.cause },
    )
    this.name = "MigrationLockTimeoutError"
    this.key = args.key
    this.timeoutMs = args.timeoutMs
  }
}

/** Whether the dialect has a lock apart from the transaction itself. */
export function hasAdvisoryLock(dialect: string): boolean {
  return dialect !== "sqlite"
}

/** Take the migration lock on `conn` or throw; a no-op on SQLite. */
export async function takeLock(
  conn: MigrationDb,
  owner: LockOwner,
  timeoutMs: number,
): Promise<void> {
  switch (conn.dialectName()) {
    case "pg":
      return takePgLock(conn, owner, timeoutMs)
    case "mysql":
      return takeMysqlLock(conn, timeoutMs)
    case "mssql":
      return takeMssqlLock(conn, owner, timeoutMs)
  }
}

/** Give back a lock {@link takeLock} took for the session. */
export async function releaseLock(conn: MigrationDb): Promise<void> {
  const sql = {
    pg: `SELECT pg_advisory_unlock(hashtext('${LOCK_KEY}'))`,
    mysql: `SELECT RELEASE_LOCK('${LOCK_KEY}')`,
    mssql: `BEGIN EXEC sp_releaseapplock @Resource = '${LOCK_KEY}', @LockOwner = 'Session' END`,
    sqlite: undefined,
  }[conn.dialectName()]
  if (sql !== undefined) await conn.executeCompiledNoRows({ sql, params: [] }, NO_LIMIT)
}

/** Whether nobody holds the migration lock now. What is taken to find out is given back at once. */
export function isLockFree(db: MigrationDb): Promise<boolean> {
  return db.connection(async (conn) => {
    switch (conn.dialectName()) {
      case "pg": {
        const locked = await readValue(
          conn,
          `SELECT pg_try_advisory_lock(hashtext('${LOCK_KEY}')) AS locked`,
        )
        if (locked === true) await releaseLock(conn)
        return locked === true
      }
      case "mysql":
        return Number(await readValue(conn, `SELECT IS_FREE_LOCK('${LOCK_KEY}') AS free`)) === 1
      case "mssql": {
        const sql = `SELECT APPLOCK_TEST('public', '${LOCK_KEY}', 'Exclusive', 'Session') AS free`
        return Number(await readValue(conn, sql)) === 1
      }
      case "sqlite":
        return isSqliteFree(conn)
    }
  })
}

async function isSqliteFree(conn: MigrationDb): Promise<boolean> {
  const before = await readLockWait(conn)
  await setLockWait(conn, "0")
  try {
    await conn.executeCompiledNoRows({ sql: "BEGIN IMMEDIATE", params: [] }, NO_LIMIT)
    await conn.executeCompiledNoRows({ sql: "ROLLBACK", params: [] }, NO_LIMIT)
    return true
  } catch (error) {
    if (!isSqliteBusy(error)) throw error
    return false
  } finally {
    await setLockWait(conn, before).catch(() => {})
  }
}

// A session that waits inside pg_advisory_lock holds a snapshot, and a CREATE INDEX CONCURRENTLY of
// the session that has the lock waits for that snapshot: a deadlock. Asking again does not.
async function takePgLock(conn: MigrationDb, owner: LockOwner, timeoutMs: number): Promise<void> {
  const fn = owner === "transaction" ? "pg_try_advisory_xact_lock" : "pg_try_advisory_lock"
  const deadline = Date.now() + timeoutMs
  for (let delay = 100; ; delay = Math.min(delay * 2, 1000)) {
    const locked = await readValue(conn, `SELECT ${fn}(hashtext('${LOCK_KEY}')) AS locked`)
    if (locked === true) return
    const left = deadline - Date.now()
    if (locked !== false || left <= 0) {
      throw new MigrationLockTimeoutError({
        key: LOCK_KEY,
        timeoutMs,
        cause: locked === false ? undefined : new Error(`${fn} returned ${locked}`),
      })
    }
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(delay, left)))
  }
}

async function takeMysqlLock(conn: MigrationDb, timeoutMs: number): Promise<void> {
  const seconds = Math.ceil(timeoutMs / 1000)
  const code = await readValue(conn, `SELECT GET_LOCK('${LOCK_KEY}', ${seconds}) AS code`)
  if (Number(code) === 1) return
  throw new MigrationLockTimeoutError({
    key: LOCK_KEY,
    timeoutMs,
    cause: Number(code ?? Number.NaN) === 0 ? undefined : new Error(`GET_LOCK returned ${code}`),
  })
}

async function takeMssqlLock(
  conn: MigrationDb,
  owner: LockOwner,
  timeoutMs: number,
): Promise<void> {
  const lockOwner = owner === "transaction" ? "Transaction" : "Session"
  for (let left = timeoutMs; ; left -= MSSQL_WAIT_MS) {
    const code = await readValue(
      conn,
      `DECLARE @r int; EXEC @r = sp_getapplock @Resource = '${LOCK_KEY}', @LockMode = 'Exclusive', @LockOwner = '${lockOwner}', @LockTimeout = ${Math.min(left, MSSQL_WAIT_MS)}; SELECT @r AS code`,
    )
    if (code === 0 || code === 1) return
    if (code === -1 && left > MSSQL_WAIT_MS) continue
    throw new MigrationLockTimeoutError({
      key: LOCK_KEY,
      timeoutMs,
      cause: code === -1 ? undefined : new Error(`sp_getapplock returned ${code}`),
    })
  }
}

/**
 * SQLite's lock is the write transaction itself: run `fn` in one, waiting `lockTimeoutMs` for it.
 * Without `lockTimeoutMs` a busy database is the driver's error, not a lock timeout.
 */
export async function sqliteTransaction<T>(
  conn: MigrationDb,
  waits: { lockTimeoutMs: number | undefined; ddlLockTimeoutMs: number | undefined },
  fn: (tx: MigrationDb) => Promise<T>,
): Promise<T> {
  const { lockTimeoutMs, ddlLockTimeoutMs } = waits
  const before = await readLockWait(conn)
  let begun = false
  await setLockWait(conn, String(lockTimeoutMs ?? ddlLockTimeoutMs))
  try {
    return await conn.transaction(async (tx) => {
      begun = true
      await setLockWait(tx, ddlLockTimeoutMs === undefined ? before : String(ddlLockTimeoutMs))
      return fn(tx)
    })
  } catch (cause) {
    if (begun || lockTimeoutMs === undefined || !isSqliteBusy(cause)) throw cause
    throw new MigrationLockTimeoutError({ key: LOCK_KEY, timeoutMs: lockTimeoutMs, cause })
  } finally {
    await setLockWait(conn, before).catch(() => {})
  }
}

/**
 * Read and migrate on one SQLite connection that waits `timeoutMs` for the other writer: reading
 * the live schema needs the write transaction too, before the migration begins its own.
 */
export async function sqliteSession<T>(
  conn: MigrationDb,
  timeoutMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  const before = await readLockWait(conn)
  await setLockWait(conn, String(timeoutMs))
  try {
    return await fn()
  } catch (cause) {
    if (!isSqliteBusy(cause)) throw cause
    throw new MigrationLockTimeoutError({ key: LOCK_KEY, timeoutMs, cause })
  } finally {
    await setLockWait(conn, before).catch(() => {})
  }
}

function isSqliteBusy(error: unknown): boolean {
  const native = error instanceof DbError ? error.cause : error
  const { code, message } = native as { code?: unknown; message?: unknown }
  return String(code).startsWith("SQLITE_BUSY") || String(message).includes("database is locked")
}

const LOCK_WAIT: Record<
  SQLDialect,
  { read: string; set: (value: string) => string; value: (ms: number) => string }
> = {
  pg: {
    read: "SELECT current_setting('lock_timeout') AS value",
    set: (value) => `SET lock_timeout = '${value}'`,
    value: (ms) => `${ms}ms`,
  },
  mysql: {
    read: "SELECT @@SESSION.lock_wait_timeout AS value",
    set: (value) => `SET SESSION lock_wait_timeout = ${value}`,
    value: (ms) => String(Math.ceil(ms / 1000)),
  },
  mssql: {
    read: "SELECT @@LOCK_TIMEOUT AS value",
    set: (value) => `SET LOCK_TIMEOUT ${value}`,
    value: String,
  },
  sqlite: {
    read: "PRAGMA busy_timeout",
    set: (value) => `PRAGMA busy_timeout = ${value}`,
    value: String,
  },
}

/** How long a statement of this session waits for a table lock, as the database writes it. */
export async function readLockWait(conn: MigrationDb): Promise<string | undefined> {
  const value = await readValue(conn, LOCK_WAIT[conn.dialectName()].read)
  return value === undefined || value === null ? undefined : String(value)
}

/** Set what {@link readLockWait} reads. A wait that could not be read is left as it is. */
export async function setLockWait(conn: MigrationDb, value: string | undefined): Promise<void> {
  if (value === undefined) return
  const dialect = conn.dialectName()
  const sql = LOCK_WAIT[dialect].set(value)
  // The PRAGMA returns the new value, and better-sqlite3 refuses to execute what returns rows.
  if (dialect === "sqlite") await readValue(conn, sql)
  else await conn.executeCompiledNoRows({ sql, params: [] }, NO_LIMIT)
}

export function lockWaitValue(dialect: SQLDialect, ms: number): string {
  return LOCK_WAIT[dialect].value(ms)
}

async function readValue(conn: MigrationDb, sql: string): Promise<unknown> {
  const driver = conn.driverOrNull()!
  const rows = await runQuery(driver, { sql, params: [] }, (r) => r, NO_LIMIT, conn.runContext?.())
  return rows[0] === undefined ? undefined : Object.values(rows[0])[0]
}
