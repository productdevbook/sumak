import { runQuery } from "../driver/execute.ts"
import { SumakError } from "../errors.ts"
import type { MigrationDb } from "./db.ts"

const LOCK_KEY = "sumak-migrate"
const LOCK_TIMEOUT_MS = 30_000
// The mssql package gives up on a request after 15 s, so a longer wait is several requests.
const MSSQL_WAIT_MS = 10_000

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

/** Take the migration lock on `conn`; a no-op on SQLite. */
export async function takeLock(conn: MigrationDb, owner: LockOwner): Promise<void> {
  switch (conn.dialectName()) {
    case "pg": {
      const fn = owner === "transaction" ? "pg_advisory_xact_lock" : "pg_advisory_lock"
      await conn.executeCompiledNoRows({ sql: `SELECT ${fn}(hashtext('${LOCK_KEY}'))`, params: [] })
      return
    }
    case "mysql":
      return takeMysqlLock(conn, LOCK_TIMEOUT_MS)
    case "mssql":
      return takeMssqlLock(conn, owner, LOCK_TIMEOUT_MS)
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
  if (sql !== undefined) await conn.executeCompiledNoRows({ sql, params: [] })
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

async function readValue(conn: MigrationDb, sql: string): Promise<unknown> {
  const driver = conn.driverOrNull()!
  const rows = await runQuery(driver, { sql, params: [] }, (r) => r, undefined, conn.onQuery?.())
  return rows[0] === undefined ? undefined : Object.values(rows[0])[0]
}
