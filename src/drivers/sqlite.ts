import { insertIdOf, isInsertStatement } from "../driver/insert-id.ts"
import type { Driver, DriverCallOptions, Row } from "../driver/types.ts"
import { abortError } from "../driver/types.ts"
import { InvalidConfigError, InvalidParameterError } from "../errors.ts"
import { once } from "./init.ts"

/**
 * How a driver for an SQLite database in this process sets it up. `Db` is the type of the client's
 * database, which `init` receives.
 *
 * ```ts
 * import { DatabaseSync } from "node:sqlite"
 * import { nodeSqliteDriver } from "sumak/drivers/node-sqlite"
 * import type { SqliteDriverOptions } from "sumak/drivers/node-sqlite"
 *
 * const options: SqliteDriverOptions<DatabaseSync> = {
 *   statementCache: 500,
 *   init: (db) => db.exec("PRAGMA journal_mode = WAL"),
 * }
 * const driver = nodeSqliteDriver(new DatabaseSync("app.db"), options)
 * ```
 */
export interface SqliteDriverOptions<Db> {
  /** Whether SQLite enforces foreign keys on this connection. Default: true */
  readonly foreignKeys?: boolean
  /**
   * How many prepared statements are kept, by their SQL text; the least recently used one goes
   * first. `0` keeps none. Default: 128
   */
  readonly statementCache?: number
  /** Runs once, before the first statement. When it fails, that statement fails and the next retries. */
  init?(db: Db): unknown
}

/** A prepared statement, in what better-sqlite3, `node:sqlite` and `bun:sqlite` share. */
export interface SqliteStatement {
  /** Whether the statement returns rows, where the client says so. */
  readonly reader?: boolean
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  all(...params: any[]): unknown[]
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run(...params: any[]): { changes: number | bigint; lastInsertRowid: number | bigint }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  iterate(...params: any[]): Iterable<unknown>
}

export interface SqliteDatabase<S extends SqliteStatement> {
  prepare(sql: string): S
  exec(sql: string): unknown
  close?(): unknown
}

/** What one client does differently from the others. */
export interface SqliteClient<S extends SqliteStatement> {
  readonly name: string
  /** Whether other statements may run while one is being streamed. */
  readonly stream: "interleaved" | "exclusive"
  /** Makes the statement read every integer as a `bigint`. */
  readExactly(statement: S): void
  /** Frees a statement that is not used again, where the client does not leave it to the GC. */
  release?(statement: S): void
  /** A row as a plain object, where the client gives another. */
  plain?(row: Row): Row
  /** Whether a kept statement that selects `*` follows a change of its table. */
  readonly keepsStar: boolean
  /** Whether `changes` of `run()` is the count of that statement alone, without its triggers. */
  readonly countsOwn: boolean
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER)
const MIN_SAFE = -MAX_SAFE

const PRAGMA = /^\s*PRAGMA\b/i
const SELECTS_STAR = /(?:\bselect(?:\s+distinct)?|\breturning|,)\s*\*|\.\*/i
/** The statements that set SQLite's change count; after any other it still holds the last one's. */
const WRITES =
  /^(?:\s|--[^\n]*\n|\/\*(?:[^*]|\*(?!\/))*\*\/)*(?:insert|update|delete|replace|with)\b/i
const COUNTS = "SELECT changes() AS changes, total_changes() AS total"

/** Bytes of length 0 that still have an address: a client binds NULL for a view without one. */
const NO_BYTES = new Uint8Array(1).subarray(0, 0)

/** What the clients would store as something else: no bytes, and a bigint past 64 bits. */
function bindable(params: readonly unknown[]): unknown[] {
  return params.map((value, i) => {
    if (value instanceof Uint8Array && value.length === 0) return NO_BYTES
    if (typeof value === "bigint" && BigInt.asIntN(64, value) !== value) {
      throw new InvalidParameterError({
        position: i + 1,
        message: `parameter ${i + 1} is a bigint that does not fit in the 64 bits of an SQLite integer`,
      })
    }
    return value
  })
}

/** Read exactly, every integer is a bigint; one that a number holds becomes a number. */
function smallAsNumber(row: Row): Row {
  for (const key of Object.keys(row)) {
    const value = row[key]
    if (typeof value === "bigint" && value >= MIN_SAFE && value <= MAX_SAFE)
      row[key] = Number(value)
  }
  return row
}

const same = (row: Row): Row => row

/** The driver of a synchronous SQLite client; the adapters add what theirs does differently. */
export function sqliteDriver<S extends SqliteStatement, Db extends SqliteDatabase<S>>(
  db: Db,
  options: SqliteDriverOptions<Db>,
  client: SqliteClient<S>,
): Driver {
  const { foreignKeys = true, statementCache = 128 } = options
  if (!Number.isSafeInteger(statementCache) || statementCache < 0) {
    throw new InvalidConfigError(
      `statementCache must be a non-negative integer, got ${String(statementCache)}.`,
      "statementCache",
    )
  }
  const { plain = same } = client
  const setUp = once(options.init?.bind(options), (connection: Db) => connection)
  db.exec(`PRAGMA foreign_keys = ${foreignKeys ? "ON" : "OFF"}`)

  const make = (sql: string, exact: boolean): S => {
    const statement = db.prepare(sql)
    if (exact) client.readExactly(statement)
    return statement
  }
  const keeps = (sql: string): boolean =>
    statementCache > 0 && !PRAGMA.test(sql) && (client.keepsStar || !SELECTS_STAR.test(sql))

  const kept = new Map<string, S>()
  /** Runs `use` with the statement of `sql`, prepared before or now. */
  const using = <T>(sql: string, exact: boolean, use: (statement: S) => T): T => {
    const key = `${exact ? "bigint" : "number"}:${sql}`
    const known = kept.get(key)
    if (known) {
      kept.delete(key)
      kept.set(key, known)
      return use(known)
    }
    const statement = make(sql, exact)
    if (!keeps(sql)) {
      try {
        return use(statement)
      } finally {
        client.release?.(statement)
      }
    }
    if (kept.size >= statementCache) {
      const [oldest, dropped] = kept.entries().next().value!
      kept.delete(oldest)
      client.release?.(dropped)
    }
    kept.set(key, statement)
    return use(statement)
  }

  const counts = (): { changes: number; total: number } => {
    const [row] = using(COUNTS, false, (statement) => statement.all()) as Row[]
    return { changes: Number(row!.changes), total: Number(row!.total) }
  }

  // The client is synchronous: a signal can only stop a statement that has not started.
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
            for (const statement of kept.values()) client.release?.(statement)
            kept.clear()
            db.close!()
          },
        }
      : {}),
    name: client.name,
    connection: "single",
    capabilities: {
      dialect: "sqlite",
      transactions: "interactive",
      savepoints: true,
      isolation: [],
      stream: client.stream,
      cancel: "none",
      namedStatements: false,
      settings: false,
      copy: false,
    },
    async query(sql, params, options) {
      await ready(options)
      const exact = options?.hints?.bigint === true
      const values = bindable(params)
      return using(sql, exact, (statement) => {
        if (statement.reader === false) {
          statement.run(...values)
          return []
        }
        const rows = (statement.all(...values) as Row[]).map(plain)
        if (exact) for (const row of rows) smallAsNumber(row)
        return rows
      })
    },
    async execute(sql, params, options) {
      await ready(options)
      const insert = isInsertStatement(sql)
      const writes = WRITES.test(sql)
      const values = bindable(params)
      const before = writes && !client.countsOwn ? counts().total : 0
      const r = using(sql, insert, (statement) => statement.run(...values))
      let affected = writes ? Number(r.changes) : 0
      if (writes && !client.countsOwn) {
        const { changes, total } = counts()
        affected = total === before ? 0 : changes
      }
      const insertId = affected > 0 && insert ? insertIdOf(r.lastInsertRowid) : undefined
      return insertId === undefined ? { affected } : { affected, insertId }
    },
    async *stream(sql, params, options) {
      await ready(options)
      const exact = options?.hints?.bigint === true
      const values = bindable(params)
      // Its own statement: a kept one could be asked for again while the stream reads it.
      const statement = make(sql, exact)
      try {
        if (statement.reader === false) {
          statement.run(...values)
          return
        }
        for (const given of statement.iterate(...values) as Iterable<Row>) {
          if (options?.signal?.aborted) throw abortError(options.signal)
          const row = plain(given)
          yield exact ? smallAsNumber(row) : row
        }
      } finally {
        client.release?.(statement)
      }
    },
  }
}
