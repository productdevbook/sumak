import { insertIdOf, isInsertStatement } from "../driver/insert-id.ts"
import type { Driver, DriverCallOptions, Row } from "../driver/types.ts"
import { abortError } from "../driver/types.ts"
import { InvalidConfigError } from "../errors.ts"
import { once } from "./init.ts"

/**
 * Minimal surface of `better-sqlite3`'s Database class that sumak uses.
 * The real package is a native module; we depend on nothing at build
 * time. The `.prepare(sql)` / `.all(params)` / `.run(params)` chain is
 * the whole API we exercise.
 */
export interface BetterSqlite3Database {
  prepare(sql: string): BetterSqlite3Statement
  exec(sql: string): void
  /** Closes the database; `db.close()` calls it. */
  close?(): unknown
}

export interface BetterSqlite3Statement {
  /** Whether the statement returns rows; `.all()` throws on one that does not. */
  readonly reader?: boolean
  /** Whether an iterator is reading the statement. */
  readonly busy?: boolean
  all(...params: unknown[]): Record<string, unknown>[]
  /** Reads every integer of this statement as a `bigint`. */
  safeIntegers?(on?: boolean): BetterSqlite3Statement
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint }
  /** Present on the real statement; makes `lastInsertRowid` exact beyond 2^53. */
  safeIntegers?(toggleState?: boolean): unknown
  /**
   * better-sqlite3's `.iterate(...params)` returns a synchronous
   * iterator that pulls one row at a time from the native cursor.
   * sumak's streaming adapter bridges this into an `AsyncIterable`
   * so the `for await` protocol and the `Driver.stream()` contract
   * both work.
   */
  iterate(...params: unknown[]): IterableIterator<Record<string, unknown>>
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER)
const MIN_SAFE = -MAX_SAFE

const PRAGMA = /^\s*PRAGMA\b/i

/** Under `safeIntegers` every integer is a bigint; one that a number holds becomes a number. */
function smallAsNumber(row: Row): Row {
  for (const key of Object.keys(row)) {
    const value = row[key]
    if (typeof value === "bigint" && value >= MIN_SAFE && value <= MAX_SAFE)
      row[key] = Number(value)
  }
  return row
}

/**
 * How the driver sets the database up.
 *
 * ```ts
 * import Database from "better-sqlite3"
 * import { betterSqlite3Driver } from "sumak/drivers/better-sqlite3"
 *
 * const driver = betterSqlite3Driver(new Database("app.db"), {
 *   statementCache: 500,
 *   init: (db) => db.exec("PRAGMA journal_mode = WAL"),
 * })
 * ```
 */
export interface BetterSqlite3DriverOptions {
  /** Whether SQLite enforces foreign keys on this connection. Default: true */
  readonly foreignKeys?: boolean
  /**
   * How many prepared statements are kept, by their SQL text; the least recently used one goes
   * first. `0` keeps none. Default: 128
   */
  readonly statementCache?: number
  /** Runs once, before the first statement. When it fails, that statement fails and the next retries. */
  init?(db: BetterSqlite3Database): unknown
}

/**
 * Adapt a `better-sqlite3` Database to sumak's {@link Driver}.
 * better-sqlite3 is synchronous and extremely fast, so we wrap its
 * results in `Promise.resolve` rather than using `async`/await (which
 * always yields at least one microtask).
 *
 * ```ts
 * import Database from "better-sqlite3"
 * import { sumak } from "sumak"
 * import { betterSqlite3Driver } from "sumak/drivers/better-sqlite3"
 * import { sqliteDialect } from "sumak/sqlite"
 *
 * const db = sumak({
 *   dialect: sqliteDialect(),
 *   driver: betterSqlite3Driver(new Database(":memory:")),
 *   schema,
 * })
 * ```
 *
 * The driver is `connection: "single"`: better-sqlite3's own `db.transaction(fn)` is
 * synchronous and rejects an `await` inside the callback, so sumak sends `BEGIN IMMEDIATE` (or
 * `BEGIN <locking>`), COMMIT and ROLLBACK itself and serialises every caller of the database.
 */
export function betterSqlite3Driver(
  db: BetterSqlite3Database,
  options: BetterSqlite3DriverOptions = {},
): Driver {
  const { foreignKeys = true, statementCache = 128 } = options
  if (!Number.isSafeInteger(statementCache) || statementCache < 0) {
    throw new InvalidConfigError(
      `statementCache must be a non-negative integer, got ${String(statementCache)}.`,
      "statementCache",
    )
  }
  const init = options.init?.bind(options)
  const setUp = once(init, (connection: BetterSqlite3Database) => connection)
  db.exec(`PRAGMA foreign_keys = ${foreignKeys ? "ON" : "OFF"}`)

  const kept = new Map<string, BetterSqlite3Statement>()
  const prepare = (sql: string, exact: boolean): BetterSqlite3Statement => {
    const key = `${exact ? "bigint" : "number"}:${sql}`
    const known = kept.get(key)
    // A statement a stream is reading cannot run a second time beside it.
    if (known && known.busy !== true) {
      kept.delete(key)
      kept.set(key, known)
      return known
    }
    const stmt = db.prepare(sql)
    if (exact) stmt.safeIntegers?.(true)
    if (known || statementCache === 0 || PRAGMA.test(sql)) return stmt
    if (kept.size >= statementCache) kept.delete(kept.keys().next().value!)
    kept.set(key, stmt)
    return stmt
  }

  // better-sqlite3 is synchronous: a signal can only stop a statement that has not started.
  const ready = async (opts?: DriverCallOptions): Promise<void> => {
    if (opts?.signal?.aborted) throw abortError(opts.signal)
    if (!setUp) return
    await setUp(db)
    if (opts?.signal?.aborted) throw abortError(opts.signal)
  }

  return {
    ...(typeof db.close === "function"
      ? {
          close: async () => {
            db.close!()
          },
        }
      : {}),
    name: "betterSqlite3Driver",
    connection: "single",
    capabilities: {
      dialect: "sqlite",
      transactions: "interactive",
      savepoints: true,
      isolation: [],
      stream: "exclusive",
      cancel: "none",
      namedStatements: false,
      settings: false,
      copy: false,
    },
    async query(sql, params, options) {
      await ready(options)
      const exact = options?.hints?.bigint === true
      const stmt = prepare(sql, exact)
      if (stmt.reader === false) {
        stmt.run(...params)
        return []
      }
      const rows = stmt.all(...params) as Row[]
      if (exact) for (const row of rows) smallAsNumber(row)
      return rows
    },
    async execute(sql, params, options) {
      await ready(options)
      const insert = isInsertStatement(sql)
      const r = prepare(sql, insert).run(...params)
      const affected = Number(r.changes)
      const insertId = affected > 0 && insert ? insertIdOf(r.lastInsertRowid) : undefined
      return insertId === undefined ? { affected } : { affected, insertId }
    },
    async *stream(sql, params, options) {
      await ready(options)
      const exact = options?.hints?.bigint === true
      const stmt = prepare(sql, exact)
      if (stmt.reader === false) {
        stmt.run(...params)
        return
      }
      for (const row of stmt.iterate(...params) as Iterable<Row>) {
        if (options?.signal?.aborted) throw abortError(options.signal)
        yield exact ? smallAsNumber(row) : row
      }
    },
  }
}
