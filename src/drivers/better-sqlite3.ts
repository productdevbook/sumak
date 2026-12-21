import { insertIdOf, isInsertStatement } from "../driver/insert-id.ts"
import type { Driver, DriverCallOptions, ExecuteResult, Row } from "../driver/types.ts"
import { abortError } from "../driver/types.ts"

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
export function betterSqlite3Driver(db: BetterSqlite3Database): Driver {
  // better-sqlite3 is synchronous; we can only honour a signal that's
  // already aborted at call time (once we're inside `.all()` / `.run()`,
  // the JS main thread is blocked until the native call returns).
  const checkSignal = (opts?: DriverCallOptions): void => {
    if (opts?.signal?.aborted) throw abortError(opts.signal)
  }

  const runQuery = (
    sql: string,
    params: readonly unknown[],
    hints: DriverCallOptions["hints"],
  ): Row[] => {
    const stmt = db.prepare(sql)
    if (hints?.bigint !== true || stmt.safeIntegers === undefined)
      return stmt.all(...params) as Row[]
    stmt.safeIntegers(true)
    const rows = stmt.all(...params) as Row[]
    for (const row of rows) {
      for (const key of Object.keys(row)) {
        const value = row[key]
        if (typeof value === "bigint" && value >= MIN_SAFE && value <= MAX_SAFE)
          row[key] = Number(value)
      }
    }
    return rows
  }

  const runExecute = (sql: string, params: readonly unknown[]): ExecuteResult => {
    const stmt = db.prepare(sql)
    const insert = isInsertStatement(sql)
    if (insert) stmt.safeIntegers?.(true)
    const r = stmt.run(...params)
    const affected = Number(r.changes)
    const insertId = affected > 0 && insert ? insertIdOf(r.lastInsertRowid) : undefined
    return insertId === undefined ? { affected } : { affected, insertId }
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
      checkSignal(options)
      return runQuery(sql, params, options?.hints)
    },
    async execute(sql, params, options) {
      checkSignal(options)
      return runExecute(sql, params)
    },
    async *stream(sql, params, options) {
      checkSignal(options)
      // better-sqlite3's .iterate() is sync-pull: each .next() runs
      // a synchronous call into the native binding, so the event
      // loop can still breathe between batches from the consumer's
      // `await`s but we don't prefetch. Aborted signal mid-stream
      // surfaces as the next yield throwing AbortError — callers
      // drop out of the `for await` and the iterator's finally
      // closes the statement.
      const stmt = db.prepare(sql)
      for (const row of stmt.iterate(...params)) {
        checkSignal(options)
        yield row as Row
      }
    },
  }
}
