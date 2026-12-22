import { setStatements } from "../driver/settings.ts"
import { attachRollbackError, beginStatements } from "../driver/transaction.ts"
import type {
  Driver,
  DriverCallOptions,
  DriverPinOptions,
  DriverTransactionOptions,
  Row,
} from "../driver/types.ts"
import { abortError, withSignal } from "../driver/types.ts"
import { TransactionRolledBackError } from "../errors.ts"
import { onceInSession } from "./init.ts"
import { lend } from "./lend.ts"
import { connectionLost } from "./listen.ts"
import { writeCopy } from "./pg-copy.ts"
import type { PgCopyStream } from "./pg-copy.ts"
import { pgText } from "./pg-text.ts"
import { ready } from "./ready.ts"

/** What a query of `postgres` resolves with: its rows, and what the server said of it. */
export interface PostgresJsResult {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [Symbol.iterator](): Iterator<any>
  readonly count: number | null
  readonly command: string
}

/** The stream a `COPY … FROM STDIN` of `postgres` writes to; it has `count` once it is done. */
export interface PostgresJsCopyStream {
  write(chunk: string, callback: () => void): unknown
  end(): unknown
  destroy(error?: Error): unknown
  on(event: "error", listener: (error: Error) => void): unknown
  on(event: "finish", listener: () => void): unknown
}

/** A query of `postgres`, sent when it is awaited. */
export interface PostgresJsQuery extends PromiseLike<PostgresJsResult> {
  parsers(parsers: Record<number, (raw: string) => unknown>): PostgresJsQuery
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  cursor(rows: number): AsyncIterable<any[]>
  writable(): Promise<PostgresJsCopyStream>
  cancel(): Promise<void>
  /** Null until the server has said that the query is complete. */
  readonly statement?: unknown
}

/** What sumak calls on `sql` and on a connection it reserved. */
export interface PostgresJsQueryable {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  unsafe(query: string, parameters?: any[], options?: { prepare?: boolean }): PostgresJsQuery
  typed(value: string | null, oid: number): unknown
}

/** A connection `sql.reserve()` lent. */
export interface PostgresJsReserved extends PostgresJsQueryable {
  release(): unknown
}

/** What sumak calls on the `sql` of `postgres()`. */
export interface PostgresJsClient extends PostgresJsQueryable {
  reserve(): Promise<PostgresJsReserved>
  /** Closes the pool once its queries are done; `db.close()` calls it. */
  end(): Promise<void>
  /** Listens on a connection of its own, which it opens again when it is lost. */
  listen?(
    channel: string,
    onnotify: (payload: string) => void,
    onlisten?: () => void,
    onerror?: (error: Error) => void,
  ): PromiseLike<{ unlisten(): Promise<void> }>
}

/**
 * How the driver uses the client.
 *
 * ```ts
 * import postgres from "postgres"
 * import { postgresJsDriver } from "sumak/drivers/postgres-js"
 *
 * const driver = postgresJsDriver(postgres(process.env.DATABASE_URL!), { prepare: true })
 * ```
 */
export interface PostgresJsDriverOptions<Sql extends PostgresJsClient = PostgresJsClient> {
  /**
   * Keeps every statement with parameters as a prepared one on its connection, under a name the
   * client gives it. Default false; leave it so behind a pooler that does not follow them.
   */
  readonly prepare?: boolean
  /**
   * Runs once on each connection, before its first statement, for settings of the session. Every
   * call then reserves a connection and asks it whether it is set up, one round trip more.
   *
   * ```ts
   * import postgres from "postgres"
   * import { postgresJsDriver } from "sumak/drivers/postgres-js"
   *
   * const driver = postgresJsDriver(postgres(process.env.DATABASE_URL!), {
   *   init: (connection) => connection.unsafe("SET statement_timeout = '30s'"),
   * })
   * ```
   */
  init?(connection: Awaited<ReturnType<Sql["reserve"]>>): unknown
}

const asText = (raw: string): string => raw

/** `timestamp`, `date`, `interval` and their arrays; the client reads the first two as local time. */
const PARSERS = {
  1082: asText,
  1114: asText,
  1115: asText,
  1182: asText,
  1186: asText,
  1187: asText,
}

/** `unknown`: the server infers the type, and the client sends the text as it is. */
const UNKNOWN = 705

const ignore = (): void => {}

const cancel = (query: PostgresJsQuery): void => {
  query.cancel().catch(ignore)
}

/** `postgres` 4.1 ends a cursor whose connection was lost between two batches as if it were read. */
function assertComplete(query: PostgresJsQuery): void {
  if (query.statement !== null) return
  throw Object.assign(new Error("the connection was lost before the last row"), {
    code: "CONNECTION_CLOSED",
  })
}

/** PostgreSQL answers COMMIT with ROLLBACK when a statement of the transaction failed. */
function assertCommitted(result: PostgresJsResult): void {
  if (result.command === "ROLLBACK") throw new TransactionRolledBackError()
}

interface Lent {
  readonly on: PostgresJsReserved
  close(): Promise<void>
}

/**
 * Adapt the `sql` of `postgres()` (postgres.js) to sumak's {@link Driver}.
 *
 * A signal or a time limit cancels the statement on the server. `.stream()` reads through a
 * cursor, `batchSize` rows at a time, and `db.copyInto()` sends its rows with `COPY`. The
 * listeners of `db.listen()` share one connection of the client's, next to its pool. The
 * client's own `transform` option must leave the column names alone.
 *
 * ```ts
 * import postgres from "postgres"
 * import { sumak } from "sumak"
 * import { postgresJsDriver } from "sumak/drivers/postgres-js"
 * import { pgDialect } from "sumak/pg"
 *
 * const sql = postgres(process.env.DATABASE_URL!)
 * const db = sumak({ dialect: pgDialect(), driver: postgresJsDriver(sql), schema })
 * const users = await db.selectFrom("users").select("id", "name").many()
 * ```
 */
export function postgresJsDriver<Sql extends PostgresJsClient>(
  sql: Sql,
  options: PostgresJsDriverOptions<Sql> = {},
): Driver {
  const { prepare = false } = options
  const init = options.init && ((on: PostgresJsReserved) => options.init!(on as never))
  const setUp = onceInSession(init, {
    async read(on, name) {
      const [row] = await on.unsafe(`SELECT current_setting('sumak.${name}', true) AS mark`)
      return (row as { mark: string | null }).mark === "done"
    },
    write: async (on, name) => on.unsafe(`SELECT set_config('sumak.${name}', 'done', false)`),
  })

  const says = {
    name: "postgresJsDriver",
    capabilities: {
      dialect: "pg",
      transactions: "interactive",
      savepoints: true,
      isolation: ["READ UNCOMMITTED", "READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"],
      stream: "exclusive",
      cancel: "server",
      namedStatements: false,
      settings: true,
      copy: true,
      ...(sql.listen ? { listen: true } : {}),
    },
  } satisfies Pick<Driver, "name" | "capabilities">

  const queryOf = (
    on: PostgresJsQueryable,
    text: string,
    params: readonly unknown[],
  ): PostgresJsQuery =>
    on
      .unsafe(
        text,
        params.map((value) => on.typed(pgText(value), UNKNOWN)),
        { prepare },
      )
      .parsers(PARSERS)

  const run = async (
    on: PostgresJsQueryable,
    text: string,
    params: readonly unknown[],
    signal?: AbortSignal,
  ): Promise<PostgresJsResult> => {
    await ready(signal, undefined)
    const query = queryOf(on, text, params)
    const result = await withSignal(signal, Promise.resolve(query), () => cancel(query))
    if (text === "COMMIT") assertCommitted(result)
    return result
  }

  const rows = async function* (
    on: PostgresJsQueryable,
    text: string,
    params: readonly unknown[],
    opts: DriverCallOptions | undefined,
  ): AsyncGenerator<Row> {
    const signal = opts?.signal
    await ready(signal, undefined)
    const query = queryOf(on, text, params)
    const cursor = query.cursor(opts?.batchSize ?? 100)[Symbol.asyncIterator]()
    let asked: Promise<unknown> | undefined
    try {
      for (;;) {
        await ready(signal, undefined)
        const batch = Promise.resolve(cursor.next())
        asked = batch
        const next = await withSignal(signal, batch, () => cancel(query))
        asked = undefined
        if (next.done) return assertComplete(query)
        for (const row of next.value as Row[]) {
          if (signal?.aborted) throw abortError(signal)
          yield row
        }
      }
    } finally {
      // A batch that arrives after the cancel holds the connection until the cursor is closed.
      if (asked) asked.then(() => cursor.return?.(), ignore)
      else await cursor.return?.()
    }
  }

  const load = async (
    on: PostgresJsQueryable,
    text: string,
    chunks: AsyncIterable<string>,
    signal: AbortSignal | undefined,
  ): Promise<number> => {
    await ready(signal, undefined)
    const query = on.unsafe(text)
    const opening = query.writable().then((stream) => {
      const target = stream as PostgresJsCopyStream & { readonly count?: number }
      const counted: PgCopyStream = {
        get rowCount() {
          return target.count ?? 0
        },
        write: (chunk, callback) => target.write(chunk, callback),
        end: () => target.end(),
        destroy: (error) => target.destroy(error),
        on: (event: "error" | "finish", listener: (error: Error) => void) =>
          target.on(event as "error", listener),
      }
      return counted
    })
    let stop: ((reason: unknown) => void) | undefined
    const done = opening.then((stream) => {
      const copy = writeCopy(stream, chunks)
      stop = copy.stop
      if (signal?.aborted) stop(abortError(signal))
      return copy.done
    })
    return withSignal(signal, done, () => {
      if (stop) stop(abortError(signal!))
      else cancel(query)
    })
  }

  const callsOn = (
    use: <T>(
      signal: AbortSignal | undefined,
      call: (on: PostgresJsQueryable) => Promise<T>,
    ) => Promise<T>,
  ): Pick<Driver, "query" | "execute" | "copy"> => ({
    query: (text, params, opts) =>
      use(opts?.signal, async (on) => [...(await run(on, text, params, opts?.signal))] as Row[]),
    execute: (text, params, opts) =>
      use(opts?.signal, async (on) => ({
        affected: (await run(on, text, params, opts?.signal)).count ?? 0,
      })),
    copy: (text, chunks, opts) => use(opts?.signal, (on) => load(on, text, chunks, opts?.signal)),
  })

  const bind = (on: PostgresJsReserved): Driver => ({
    ...says,
    connection: "single",
    ...callsOn((_signal, call) => call(on)),
    stream: (text, params, opts) => rows(on, text, params, opts),
  })

  // A released connection goes back once its queries are done, and is closed when it is left
  // inside a transaction.
  const open = async (signal: AbortSignal | undefined): Promise<Lent> => {
    await ready(signal, undefined)
    const on = await sql.reserve()
    try {
      await ready(signal, undefined)
      await setUp?.(on)
      await ready(signal, undefined)
    } catch (error) {
      on.release()
      throw error
    }
    return {
      on,
      async close() {
        on.release()
      },
    }
  }

  const checkout = async <T>(
    signal: AbortSignal | undefined,
    use: (on: PostgresJsReserved) => Promise<T>,
  ): Promise<T> => {
    const { on, close } = await lend(signal, open(signal))
    try {
      return await use(on)
    } finally {
      await close()
    }
  }

  return {
    ...says,
    connection: "pooled",
    ...callsOn((signal, call) => (setUp ? checkout(signal, call) : call(sql))),
    async *stream(text, params, opts) {
      if (!setUp) return yield* rows(sql, text, params, opts)
      const { on, close } = await lend(opts?.signal, open(opts?.signal))
      try {
        yield* rows(on, text, params, opts)
      } finally {
        await close()
      }
    },
    async transaction<T>(
      fn: (tx: Driver) => Promise<T>,
      options: DriverTransactionOptions = {},
    ): Promise<T> {
      const begin = beginStatements("pg", options)
      const settings = setStatements("pg", options.settings)
      const { signal } = options
      return checkout(signal, async (on) => {
        for (const text of begin) await run(on, text, [])
        let result: T
        try {
          await ready(signal, undefined)
          for (const { sql: text, params } of settings) await run(on, text, params)
          result = await fn(bind(on))
        } catch (error) {
          try {
            await run(on, "ROLLBACK", [])
          } catch (rollbackError) {
            attachRollbackError(error, rollbackError)
          }
          throw error
        }
        await run(on, "COMMIT", [])
        return result
      })
    },
    pin: <T>(fn: (conn: Driver) => Promise<T>, options: DriverPinOptions = {}): Promise<T> =>
      checkout(options.signal, (on) => fn(bind(on))),
    ...(sql.listen
      ? ({
          async listen(channel, { signal, onMessage, onLost }) {
            await ready(signal, undefined)
            let listening = false
            const lost = (error?: Error): void =>
              onLost(error ?? connectionLost("CONNECTION_CLOSED"))
            const { unlisten } = await sql.listen!(
              channel,
              onMessage,
              // A second one follows a reconnect; the oldest clients have no `onerror`.
              () => {
                if (listening) lost()
                listening = true
              },
              lost,
            )
            return unlisten
          },
        } satisfies Pick<Driver, "listen">)
      : {}),
    close: () => sql.end(),
  }
}
