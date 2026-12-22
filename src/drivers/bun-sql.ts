import { insertIdOf, isInsertStatement } from "../driver/insert-id.ts"
import { lease } from "../driver/lease.ts"
import type { Lease } from "../driver/lease.ts"
import { setStatements, unsetStatements } from "../driver/settings.ts"
import { attachRollbackError, beginStatements } from "../driver/transaction.ts"
import type {
  Driver,
  DriverPinOptions,
  DriverTransactionOptions,
  ExecuteResult,
  Row,
} from "../driver/types.ts"
import { abortError, withSignal } from "../driver/types.ts"
import { InvalidConfigError, TransactionRolledBackError } from "../errors.ts"
import { echo } from "../utils/quote.ts"
import { onceInSession } from "./init.ts"
import { connectionLost } from "./listen.ts"
import { pgText } from "./pg-text.ts"
import { ready } from "./ready.ts"

/** What a query of `Bun.SQL` resolves with: its rows, and what the server said of it. */
export interface BunSqlResult {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [Symbol.iterator](): Iterator<any>
  readonly count: number
  readonly command: string | null
  readonly lastInsertRowid: number | bigint | string | null
  readonly columns?: readonly { readonly name: string; readonly type: number }[] | null
}

/** What sumak calls on the writer of a `COPY … FROM STDIN`. */
export interface BunSqlWriter {
  readonly closed: Promise<unknown>
  readonly ready: Promise<unknown>
  write(chunk: string): Promise<void>
  close(): Promise<void>
  abort(reason?: unknown): Promise<void>
}

/** A query of `Bun.SQL`, sent when it is awaited. */
export interface BunSqlQuery extends PromiseLike<BunSqlResult> {
  cancel(): unknown
  writable(): { getWriter(): BunSqlWriter }
}

/** What sumak calls on every client `Bun.SQL` hands out. */
export interface BunSqlQueryable {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  unsafe(text: string, values?: any[]): BunSqlQuery
}

/** A connection `sql.reserve()` lent. */
export interface BunSqlReserved extends BunSqlQueryable {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  begin(work: (trx: BunSqlQueryable) => Promise<any>): Promise<any>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  begin(modes: string, work: (trx: BunSqlQueryable) => Promise<any>): Promise<any>
  release(): Promise<void>
  /** Closes the connection instead of giving it back. */
  close(): Promise<void>
}

/** What sumak calls on a `Bun.SQL` instance. */
export interface BunSqlClient extends BunSqlQueryable {
  readonly options: { readonly adapter?: string }
  reserve(options?: { signal?: AbortSignal }): Promise<BunSqlReserved>
  /** Closes the pool once its queries are done; `db.close()` calls it. */
  close(): Promise<void>
  /** PostgreSQL only: listens on a connection of its own, which it opens again when it is lost. */
  listen?(
    channel: string,
    onnotify: (payload: string) => void,
    onlisten?: () => void,
  ): Promise<{ unlisten(): Promise<void> }>
}

/**
 * How the driver sets its connections up.
 *
 * ```ts
 * import { SQL } from "bun"
 * import { bunSqlDriver } from "sumak/drivers/bun-sql"
 *
 * const driver = bunSqlDriver(new SQL(process.env.DATABASE_URL!), {
 *   init: (connection) => connection.unsafe("SET statement_timeout = '30s'"),
 * })
 * ```
 */
export interface BunSqlDriverOptions<Sql extends BunSqlClient = BunSqlClient> {
  /**
   * Runs once on each connection, before its first statement, for settings of the session. A
   * connection it fails on is closed. Every call then reserves a connection and asks it whether it
   * is set up, one round trip more.
   */
  init?(connection: Awaited<ReturnType<Sql["reserve"]>>): unknown
}

const NEEDS = [1, 5, 0] as const

function assertVersion(): void {
  const { version } = (globalThis as { Bun?: { version?: string } }).Bun ?? {}
  if (version === undefined) return
  const given = version.split(/[.-]/).map(Number)
  for (const [i, needed] of NEEDS.entries()) {
    const part = given[i] ?? 0
    if (part > needed) return
    if (part < needed) {
      throw new InvalidConfigError(
        `bunSqlDriver needs Bun ${NEEDS.join(".")} or newer, this is Bun ${version}`,
      )
    }
  }
}

function dialectOf(adapter: string | undefined): "pg" | "mysql" {
  switch (adapter) {
    case "postgres":
      return "pg"
    case "mysql":
    case "mariadb":
      return "mysql"
    default:
      throw new InvalidConfigError(
        `bunSqlDriver takes a Bun.SQL for PostgreSQL, MySQL or MariaDB, this one is for ${echo(adapter)}; bunSqliteDriver of "sumak/drivers/bun-sqlite" takes a Database of bun:sqlite`,
        "sql.options.adapter",
      )
  }
}

/**
 * Bun leaves the type of an object parameter to the server and sends its text, or its JSON for a
 * `json` one. A string it would store in a `json` column as a JSON string.
 */
class OpenParameter {
  readonly #text: string
  constructor(text: string) {
    this.#text = text
  }
  toString(): string {
    return this.#text
  }
  toJSON(): unknown {
    return JSON.parse(this.#text)
  }
}

function pgParameter(value: unknown): unknown {
  if (value instanceof Uint8Array) return value
  const text = pgText(value)
  // Bun takes no object for a `bytea`; the text of one starts this way.
  return text === null || text.startsWith("\\x") ? text : new OpenParameter(text)
}

const FLOAT4 = 700

/** The shortest number that is `value` in 32 bits, as PostgreSQL prints a `real`. */
function shortest(value: unknown): unknown {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.fround(value) !== value) {
    return value
  }
  for (let digits = 6; digits < 9; digits++) {
    const short = Number(value.toPrecision(digits))
    if (Math.fround(short) === value) return short
  }
  return Number(value.toPrecision(9))
}

/**
 * Bun reads some PostgreSQL arrays into typed arrays, bytes are the only one a column wants, and a
 * binary `real` with the digits of a double.
 */
function plainRow(row: Row, reals: readonly string[]): Row {
  for (const [name, value] of Object.entries(row)) {
    if (value instanceof Float32Array) row[name] = Array.from(value, shortest)
    else if (ArrayBuffer.isView(value) && !(value instanceof Uint8Array)) {
      row[name] = Array.from(value as unknown as ArrayLike<unknown>)
    }
  }
  for (const name of reals) row[name] = shortest(row[name])
  return row
}

const ignore = (): void => {}

/** Writes `chunks` one by one; settles once the server has stored them or let go of them. */
async function writeAll(writer: BunSqlWriter, chunks: AsyncIterable<string>): Promise<void> {
  const gone = writer.closed.then(() => new Promise<never>(ignore))
  gone.catch(ignore)
  writer.ready.catch(ignore)
  const source = chunks[Symbol.asyncIterator]()
  let pulling = false
  try {
    for (;;) {
      pulling = true
      const next = await Promise.race([source.next(), gone])
      pulling = false
      if (next.done) break
      await Promise.race([writer.write(next.value), gone])
    }
    await writer.close()
  } catch (error) {
    await writer.abort(error).catch(ignore)
    const closing = source.return?.()
    if (pulling) closing?.catch(ignore)
    else await closing
    throw error
  }
}

interface Lent {
  readonly on: BunSqlReserved
  readonly held: Lease
  close(): Promise<void>
}

/**
 * Adapt a `Bun.SQL` for PostgreSQL, MySQL or MariaDB to sumak's {@link Driver}. The dialect is
 * that of `sql.options.adapter`. Needs Bun 1.5.0.
 *
 * On PostgreSQL a signal or a time limit cancels the statement on the server and `db.copyInto()`
 * sends its rows with `COPY`; the listeners of `db.listen()` share one connection next to the pool,
 * and one learns that it was lost when Bun has a new one. On MySQL the call rejects and the statement runs on, and rows are
 * inserted. `Bun.SQL` has no cursors, so `.stream()` is refused.
 *
 * ```ts
 * import { SQL } from "bun"
 * import { sumak } from "sumak"
 * import { bunSqlDriver } from "sumak/drivers/bun-sql"
 * import { pgDialect } from "sumak/pg"
 *
 * const sql = new SQL("postgres://localhost/app")
 * const db = sumak({ dialect: pgDialect(), driver: bunSqlDriver(sql), schema })
 * const users = await db.selectFrom("users").select("id", "name").many()
 * ```
 */
export function bunSqlDriver<Sql extends BunSqlClient>(
  sql: Sql,
  options: BunSqlDriverOptions<Sql> = {},
): Driver {
  assertVersion()
  const dialect = dialectOf(sql.options.adapter)
  const pg = dialect === "pg"
  const init = options.init && ((on: BunSqlReserved) => options.init!(on as never))
  const setUp = onceInSession(init, {
    async read(on, name) {
      const [row] = await on.unsafe(
        pg ? `SELECT current_setting('sumak.${name}', true) AS mark` : `SELECT @${name} AS mark`,
      )
      return (row as { mark: unknown }).mark === "done"
    },
    write: async (on, name) =>
      on.unsafe(pg ? `SELECT set_config('sumak.${name}', 'done', false)` : `SET @${name} = 'done'`),
  })

  const says = {
    name: "bunSqlDriver",
    capabilities: {
      dialect,
      transactions: "interactive",
      savepoints: true,
      isolation: ["READ UNCOMMITTED", "READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"],
      stream: false,
      cancel: pg ? "server" : "local",
      namedStatements: false,
      settings: true,
      copy: pg,
      ...(pg && sql.listen ? { listen: true } : {}),
    },
  } satisfies Pick<Driver, "name" | "capabilities">

  const run = async (
    on: BunSqlQueryable,
    text: string,
    params: readonly unknown[],
    signal?: AbortSignal,
    held?: Lease,
  ): Promise<BunSqlResult> => {
    await ready(signal, held)
    const query = on.unsafe(text, pg ? params.map(pgParameter) : [...params])
    const sent = Promise.resolve(query)
    held?.track(sent, text)
    const result = await withSignal(signal, sent, () => {
      if (!pg || !held) query.cancel()
      else {
        held.cancel(sent, () => {
          query.cancel()
          return sent
        })
      }
    })
    if (text === "COMMIT" && result.command === "ROLLBACK") throw new TransactionRolledBackError()
    return result
  }

  const load = async (
    on: BunSqlQueryable,
    text: string,
    chunks: AsyncIterable<string>,
    signal: AbortSignal | undefined,
    held: Lease | undefined,
  ): Promise<number> => {
    await ready(signal, held)
    const query = on.unsafe(text)
    const writer = query.writable().getWriter()
    const done = writeAll(writer, chunks).then(async () => Number((await query).count))
    held?.track(done, text)
    return withSignal(signal, done, () => void writer.abort(abortError(signal!)).catch(ignore))
  }

  const callsOn = (
    use: <T>(
      signal: AbortSignal | undefined,
      call: (on: BunSqlQueryable, held?: Lease) => Promise<T>,
    ) => Promise<T>,
  ): Pick<Driver, "query" | "execute" | "copy"> => ({
    query: (text, params, opts) =>
      use(opts?.signal, async (on, held) => {
        const result = await run(on, text, params, opts?.signal, held)
        const rows = [...result] as Row[]
        if (!pg) return rows
        const reals = (result.columns ?? []).filter(({ type }) => type === FLOAT4)
        const names = reals.map(({ name }) => name)
        return rows.map((row) => plainRow(row, names))
      }),
    execute: (text, params, opts) =>
      use(opts?.signal, async (on, held): Promise<ExecuteResult> => {
        const result = await run(on, text, params, opts?.signal, held)
        const affected = Number(result.count ?? 0)
        const insertId =
          !pg && affected > 0 && isInsertStatement(text)
            ? insertIdOf(result.lastInsertRowid)
            : undefined
        return insertId === undefined ? { affected } : { affected, insertId }
      }),
    ...(pg
      ? {
          copy: (text, chunks, opts) =>
            use(opts?.signal, (on, held) => load(on, text, chunks, opts?.signal, held)),
        }
      : {}),
  })

  const bind = (on: BunSqlQueryable, held: Lease): Driver => ({
    ...says,
    connection: "single",
    ...callsOn((_signal, call) => call(on, held)),
  })

  const open = async (signal: AbortSignal | undefined): Promise<Lent> => {
    await ready(signal, undefined)
    let on: BunSqlReserved
    try {
      on = await sql.reserve(signal ? { signal } : {})
    } catch (error) {
      throw signal?.aborted ? abortError(signal) : error
    }
    const held = lease(signal)
    const close = async (): Promise<void> => {
      if (await held.finish()) await on.close()
      else await on.release()
    }
    try {
      await setUp?.(on)
    } catch (error) {
      held.discard()
      await close()
      throw error
    }
    if (signal?.aborted) {
      await close()
      throw abortError(signal)
    }
    return { on, held, close }
  }

  const checkout = async <T>(
    signal: AbortSignal | undefined,
    use: (on: BunSqlReserved, held: Lease) => Promise<T>,
  ): Promise<T> => {
    const { on, held, close } = await open(signal)
    try {
      return await use(on, held)
    } finally {
      await close()
    }
  }

  return {
    ...says,
    connection: "pooled",
    // Bun cannot stop a PostgreSQL statement that shares its connection with another one.
    ...callsOn((signal, call) =>
      setUp || (signal && pg) ? withSignal(signal, checkout(signal, call)) : call(sql),
    ),
    async transaction<T>(
      fn: (tx: Driver) => Promise<T>,
      options: DriverTransactionOptions = {},
    ): Promise<T> {
      const begin = beginStatements(dialect, options)
      const modes = begin.at(-1)!.replace(/^(?:BEGIN|START TRANSACTION) ?/, "")
      const settings = setStatements(dialect, options.settings)
      const { signal } = options
      return checkout(signal, async (on, held) => {
        let thrown: { readonly error: unknown } | undefined
        // Bun would await each element of an array the callback returned.
        const work = async (trx: BunSqlQueryable): Promise<{ readonly value: T }> => {
          try {
            await ready(signal, undefined)
            for (const { sql: text, params } of settings) {
              await run(trx, text, params, undefined, held)
            }
            return { value: await fn(bind(trx, held)) }
          } catch (error) {
            thrown = { error }
            throw error
          } finally {
            await held.settled()
          }
        }
        const unset = async (): Promise<void> => {
          try {
            for (const { sql: text, params } of unsetStatements(dialect, options.settings)) {
              await run(on, text, params, undefined, held)
            }
          } catch {
            // The connection is closed.
          }
        }
        for (const text of begin.slice(0, -1)) await run(on, text, [], undefined, held)
        let done: { readonly value: T }
        try {
          done = await (modes === "" ? on.begin(work) : on.begin(modes, work))
        } catch (error) {
          const code = (error as { code?: unknown } | null | undefined)?.code
          if (!thrown && code === "ERR_POSTGRES_COMMIT_ROLLED_BACK") {
            throw new TransactionRolledBackError()
          }
          const undone = thrown !== undefined && error === thrown.error
          if (undone) await unset()
          else held.discard()
          if (!thrown) throw error
          if (!undone) attachRollbackError(thrown.error, error)
          throw thrown.error
        }
        await unset()
        return done.value
      })
    },
    pin: <T>(fn: (conn: Driver) => Promise<T>, options: DriverPinOptions = {}): Promise<T> =>
      checkout(options.signal, (on, held) => fn(bind(on, held))),
    ...(pg && sql.listen
      ? ({
          async listen(channel, { signal, onMessage, onLost }) {
            await ready(signal, undefined)
            let listening = false
            const subscription = await sql.listen!(channel, onMessage, () => {
              // Bun says nothing of a lost connection, and calls this again once it has a new one.
              if (listening) onLost(connectionLost("ERR_POSTGRES_CONNECTION_CLOSED"))
              listening = true
            })
            return () => subscription.unlisten()
          },
        } satisfies Pick<Driver, "listen">)
      : {}),
    close: () => sql.close(),
  }
}
