import { lease } from "../driver/lease.ts"
import type { Lease } from "../driver/lease.ts"
import { setStatements } from "../driver/settings.ts"
import { attachRollbackError, beginStatements } from "../driver/transaction.ts"
import type {
  Driver,
  DriverCallOptions,
  DriverPinOptions,
  DriverTransactionOptions,
  ExecuteResult,
  Row,
} from "../driver/types.ts"
import { abortError, withSignal } from "../driver/types.ts"
import { InvalidConfigError, TransactionRolledBackError } from "../errors.ts"
import { echo } from "../utils/quote.ts"
import { once as oncePer } from "./init.ts"
import { lend } from "./lend.ts"
import { channelName } from "./listen.ts"
import { writeCopy } from "./pg-copy.ts"
import type { PgCopyFrom, PgCopyStream } from "./pg-copy.ts"
import { NamedStatements } from "./pg-named.ts"
import { readCursor } from "./pg-stream.ts"
import type { PgCursor, PgCursorConstructor } from "./pg-stream.ts"
import { ready } from "./ready.ts"

export type { PgCopyFrom, PgCopyStream } from "./pg-copy.ts"
export type { PgCursor, PgCursorConstructor } from "./pg-stream.ts"

/**
 * Shape of the bits of `pg.Pool` / `pg.Client` / `pg.PoolClient` that
 * sumak actually uses — intentionally narrow so callers can pass in a
 * real `pg.Pool` without a peer-dep import and so tests can pass a
 * hand-rolled mock with the same surface.
 *
 * `node-postgres` is 100% ESM-compatible at runtime but its bundled
 * types sometimes leak `any` in places; we quote only what we need.
 */
export interface PgQueryable {
  /** Present on a `pg.Client`; the adapter reads dates as text through it. */
  getTypeParser?(oid: number, format?: string): (value: string) => unknown
  /** Present on a `pg.Pool`; a client built from `options` has the same parsers. */
  Client?: new (config?: unknown) => {
    getTypeParser(oid: number, format?: string): (value: string) => unknown
  } & Partial<PgCancelClient>
  options?: unknown
  /** Closes the pool or the client; `db.close()` calls it. */
  end?(): Promise<void>
  /** The server process of a connected client; what a cancel request names. */
  readonly processID?: number | null
  /**
   * `node-postgres` accepts either the text and values, or a config object.
   * The config form is how a statement gets a name, which is what makes the
   * server keep its plan.
   */
  query(
    sql: string | PgStatement,
    values?: readonly unknown[],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null; command?: string }>
}

/** An unconnected `pg.Client` that sends one cancel request and is closed. */
export interface PgCancelClient {
  connect(): Promise<unknown>
  query(sql: string, values: readonly unknown[]): Promise<unknown>
  end(): Promise<unknown>
  on?(event: "error", listener: (error: Error) => void): unknown
}

/**
 * How a statement is stopped on the server when its signal fires or its time is up.
 *
 * ```ts
 * import { Client } from "pg"
 * import { pgDriver } from "sumak/drivers/pg"
 *
 * const config = { connectionString: process.env.DATABASE_URL }
 * const client = new Client(config)
 * await client.connect()
 * const driver = pgDriver(client, { cancelClient: () => new Client(config) })
 * ```
 */
export interface PgDriverOptions {
  /**
   * `"local"` stops waiting and lets the statement run on. Needed behind PgBouncer, where the
   * process id a client knows is not the one that runs its statements.
   */
  readonly cancel?: "local"
  /** Makes the client that sends `pg_cancel_backend`. Default for a pool: one with its options. */
  readonly cancelClient?: () => PgCancelClient
  /**
   * The default export of `pg-cursor`. With it `.stream()` reads through a server-side cursor,
   * `batchSize` rows at a time; without it `.stream()` is refused.
   *
   * ```ts
   * import Cursor from "pg-cursor"
   * import { Pool } from "pg"
   * import { pgDriver } from "sumak/drivers/pg"
   *
   * const driver = pgDriver(new Pool(), { cursor: Cursor })
   * ```
   */
  readonly cursor?: PgCursorConstructor
  /**
   * `from` of `pg-copy-streams`. With it `db.copyInto()` sends its rows with `COPY`; without it
   * they are inserted.
   *
   * ```ts
   * import { Pool } from "pg"
   * import { from } from "pg-copy-streams"
   * import { pgDriver } from "sumak/drivers/pg"
   *
   * const driver = pgDriver(new Pool(), { copyFrom: from })
   * ```
   */
  readonly copyFrom?: PgCopyFrom
  /**
   * A compiled query is kept on the server as a prepared statement, at most `max` (default 256)
   * on each connection; the least recently used one is deallocated for a new one. `false` never
   * names a statement, for a pooler that does not follow prepared statements.
   *
   * ```ts
   * import { Pool } from "pg"
   * import { pgDriver } from "sumak/drivers/pg"
   *
   * const few = pgDriver(new Pool(), { namedStatements: { max: 50 } })
   * const none = pgDriver(new Pool(), { namedStatements: false })
   * ```
   */
  readonly namedStatements?: { readonly max?: number } | false
  /**
   * Runs once on each connection, before its first statement, for settings of the session. A
   * connection it fails on is not used. Every statement then checks a client out of the pool.
   *
   * ```ts
   * import { Pool } from "pg"
   * import { pgDriver } from "sumak/drivers/pg"
   *
   * const driver = pgDriver(new Pool(), {
   *   init: (client) => client.query("SET statement_timeout = '30s'"),
   * })
   * ```
   */
  init?(client: PgQueryable): unknown
}

/** A named statement, in the shape `node-postgres` expects. */
export interface PgStatement {
  name?: string
  text: string
  values?: readonly unknown[]
  /** Per-query type parsers. */
  types?: { getTypeParser(oid: number, format?: string): (value: string) => unknown }
}

const TEXT_OIDS: ReadonlySet<number> = new Set([1114, 1082, 1186, 1115, 1182, 1187])
const asText = (value: string): string => value
const typed = new WeakMap<object, PgStatement["types"] | null>()

/**
 * `timestamp`, `date` and `interval` come back as text, because node-postgres reads the first
 * two as local time and the last as an object; the column codecs turn the text into a value.
 */
function textTypes(client: PgQueryable): PgStatement["types"] | undefined {
  const known = typed.get(client)
  if (known !== undefined) return known ?? undefined
  let fallback: ((oid: number, format?: string) => (value: string) => unknown) | undefined
  if (typeof client.getTypeParser === "function") {
    fallback = (oid, format) => client.getTypeParser!(oid, format)
  } else if (typeof client.Client === "function") {
    const parsers = new client.Client(client.options)
    fallback = (oid, format) => parsers.getTypeParser(oid, format)
  }
  const types =
    fallback === undefined
      ? null
      : {
          getTypeParser: (oid: number, format?: string) =>
            TEXT_OIDS.has(oid) ? asText : fallback(oid, format),
        }
  typed.set(client, types)
  return types ?? undefined
}

/**
 * `pg.Pool` exposes `connect()`, which hands back a client that must be `release()`-d. A
 * transaction or a pinned scope checks one out for its whole span.
 */
export interface PgPool extends PgQueryable {
  connect(): Promise<PgClient>
}

/**
 * A checked-out pool client. `release(true)` (or an error) destroys it instead of returning it
 * to the pool.
 */
export interface PgClient extends PgQueryable {
  release(err?: Error | boolean): void
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on?(event: "error" | "end" | "notification", listener: (value: any) => void): unknown
  removeListener?(event: "error", listener: (error: Error) => void): unknown
}

interface Lent {
  readonly client: PgClient
  readonly on: Lease
  readonly close: () => Promise<void>
}

const ignore = (): void => {}

/** The way to a second connection, which PostgreSQL needs to stop a statement on the first. */
function cancelClientOf(
  pool: PgQueryable,
  options: PgDriverOptions,
): (() => PgCancelClient) | undefined {
  if (options.cancel === "local") return undefined
  if (options.cancelClient) return options.cancelClient
  const { Client } = pool
  if (typeof Client !== "function" || pool.options === undefined) return undefined
  return () => new Client(pool.options) as unknown as PgCancelClient
}

function namesOf(options: PgDriverOptions): NamedStatements | undefined {
  if (options.namedStatements === false) return undefined
  const { max = 256 } = options.namedStatements ?? {}
  if (!Number.isSafeInteger(max) || max < 1) {
    throw new InvalidConfigError(
      `namedStatements.max must be a positive integer, got ${echo(max)}; use namedStatements: false to keep none`,
      "namedStatements",
    )
  }
  return new NamedStatements(max)
}

/**
 * PostgreSQL answers COMMIT with ROLLBACK when a statement of the transaction failed, and
 * node-postgres resolves that as a success.
 */
function assertCommitted(result: { command?: string }): void {
  if (result.command !== "ROLLBACK") return
  throw new TransactionRolledBackError()
}

/**
 * Adapt a `pg.Pool` (or any object with the {@link PgPool} / {@link PgQueryable} shape) to
 * sumak's {@link Driver} contract. A pool gets `transaction()` and `pin()`; a single client
 * (`pg.Client`, or anything without `connect()`) is declared `connection: "single"`.
 *
 * A signal or a time limit stops the statement on the server with `pg_cancel_backend`, sent
 * over a short-lived connection that does not count towards the pool's `max`; the pooled
 * connection is destroyed. A single client needs `cancelClient` for that.
 *
 * `db.listen()` needs a pool: each listener takes a client out of it and closes that client at the
 * end, so `max` has to leave room for them.
 *
 * ```ts
 * import { Pool } from "pg"
 * import { sumak } from "sumak"
 * import { pgDriver } from "sumak/drivers/pg"
 * import { pgDialect } from "sumak/pg"
 *
 * const pool = new Pool({ connectionString: process.env.DATABASE_URL })
 * const db = sumak({ dialect: pgDialect(), driver: pgDriver(pool), schema })
 * ```
 */
export function pgDriver(pool: PgPool | PgQueryable, options: PgDriverOptions = {}): Driver {
  const cancelClient = cancelClientOf(pool, options)
  const { cursor: Cursor, copyFrom } = options
  const names = namesOf(options)
  const setUp = oncePer(options.init?.bind(options), (client: PgQueryable) => client)
  const pooled = "connect" in pool && typeof pool.connect === "function" && !("processID" in pool)
  const says = {
    name: "pgDriver",
    capabilities: {
      dialect: "pg",
      transactions: "interactive",
      savepoints: true,
      isolation: ["READ UNCOMMITTED", "READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"],
      stream: Cursor ? "exclusive" : false,
      cancel: cancelClient ? "server" : "local",
      namedStatements: names !== undefined,
      settings: true,
      copy: copyFrom !== undefined,
      ...(pooled ? { listen: true } : {}),
    },
  } satisfies Pick<Driver, "name" | "capabilities">

  const stop = async (pid: number, live: () => boolean): Promise<void> => {
    const other = cancelClient!()
    // An 'error' event without a listener ends the process.
    other.on?.("error", ignore)
    try {
      await other.connect()
      if (live()) await other.query("SELECT pg_cancel_backend($1)", [pid])
    } finally {
      await other.end()
    }
  }

  const run = async (
    client: PgQueryable,
    sql: string,
    params: readonly unknown[],
    opts: DriverCallOptions | undefined,
    on?: Lease,
  ): Promise<{ rows: Row[]; rowCount: number }> => {
    const signal = opts?.signal
    await setUp?.(client)
    await ready(signal, on)
    const types = textTypes(client)
    const name = names && opts?.statementName
    const statement: PgStatement = {
      ...(name === undefined ? {} : { name }),
      text: sql,
      values: params,
      ...(types === undefined ? {} : { types }),
    }
    const sent =
      names && (name !== undefined || names.pending(client))
        ? names.send(client, statement, signal)
        : types === undefined
          ? client.query(sql, params)
          : client.query(statement)
    names?.note(client, sql)
    on?.track(sent, sql)
    const inflight = sent.then((r) => {
      if (sql === "COMMIT") assertCommitted(r)
      return { rows: r.rows, rowCount: r.rowCount ?? 0 }
    })
    const pid = client.processID
    return withSignal(signal, inflight, () => {
      if (on && cancelClient && typeof pid === "number") on.cancel(sent, (live) => stop(pid, live))
    })
  }

  const rows = async function* (
    Cursor: PgCursorConstructor,
    client: PgQueryable,
    sql: string,
    params: readonly unknown[],
    opts: DriverCallOptions | undefined,
    on: Lease,
  ): AsyncGenerator<Row> {
    const signal = opts?.signal
    await setUp?.(client)
    await ready(signal, on)
    const types = textTypes(client)
    const cursor = new Cursor(sql, [...params], types === undefined ? undefined : { types })
    ;(client as unknown as { query(cursor: PgCursor): unknown }).query(cursor)
    const pid = client.processID
    yield* readCursor({
      cursor,
      sql,
      batchSize: opts?.batchSize ?? 100,
      signal,
      on,
      stop: (sent) => {
        if (cancelClient && typeof pid === "number") on.cancel(sent, (live) => stop(pid, live))
      },
    })
  }

  const load = async (
    copyFrom: PgCopyFrom,
    client: PgQueryable,
    sql: string,
    chunks: AsyncIterable<string>,
    opts: DriverCallOptions | undefined,
    on: Lease,
  ): Promise<number> => {
    const signal = opts?.signal
    await setUp?.(client)
    await ready(signal, on)
    if (names?.pending(client)) await names.flush(client)
    const stream = copyFrom(sql)
    const { done, stop: giveUp } = writeCopy(stream, chunks)
    ;(client as unknown as { query(stream: PgCopyStream): unknown }).query(stream)
    on.track(done, sql)
    const pid = client.processID
    return withSignal(signal, done, () => {
      giveUp(abortError(signal!))
      if (cancelClient && typeof pid === "number") on.cancel(done, (live) => stop(pid, live))
    })
  }

  const bind = (client: PgQueryable, on: Lease): Driver => ({
    ...says,
    connection: "single",
    ...(Cursor
      ? {
          stream: (sql: string, params: readonly unknown[], opts?: DriverCallOptions) =>
            rows(Cursor, client, sql, params, opts, on),
        }
      : {}),
    ...(copyFrom
      ? {
          copy: (sql: string, chunks: AsyncIterable<string>, opts?: DriverCallOptions) =>
            load(copyFrom, client, sql, chunks, opts, on),
        }
      : {}),
    async query(sql, params, opts) {
      const { rows } = await run(client, sql, params, opts, on)
      return rows
    },
    async execute(sql, params, opts) {
      const { rowCount } = await run(client, sql, params, opts, on)
      return { affected: rowCount } satisfies ExecuteResult
    },
  })

  const closing: Pick<Driver, "close"> =
    typeof pool.end === "function" ? { close: () => pool.end!() } : {}

  if (!pooled) {
    return { ...bind(pool, lease()), ...closing }
  }
  const source = pool as PgPool

  const open = async (signal: AbortSignal | undefined): Promise<Lent> => {
    if (signal?.aborted) throw abortError(signal)
    const client = await source.connect()
    const on = lease(signal)
    client.on?.("error", on.discard)
    const close = async (): Promise<void> => {
      const destroy = await on.finish()
      client.removeListener?.("error", on.discard)
      if (destroy) client.release(true)
      else client.release()
    }
    try {
      await setUp?.(client)
    } catch (error) {
      on.discard()
      await close()
      throw error
    }
    if (signal?.aborted) {
      await close()
      throw abortError(signal)
    }
    return { client, on, close }
  }

  const checkout = async <T>(
    signal: AbortSignal | undefined,
    use: (client: PgClient, on: Lease) => Promise<T>,
  ): Promise<T> => {
    const { client, on, close } = await open(signal)
    try {
      return await use(client, on)
    } finally {
      await close()
    }
  }

  // A statement that may be cancelled needs a connection of its own, whose process id is known, and
  // so does a named one: what is prepared belongs to one connection.
  const once = <T>(
    opts: DriverCallOptions | undefined,
    use: (client: PgQueryable, on?: Lease) => Promise<T>,
  ): Promise<T> => {
    const signal = opts?.signal
    return setUp || (signal && cancelClient) || (names && opts?.statementName !== undefined)
      ? withSignal(signal, checkout(signal, use))
      : use(source)
  }

  return {
    ...says,
    ...closing,
    connection: "pooled",
    async query(sql, params, opts) {
      const { rows } = await once(opts, (client, on) => run(client, sql, params, opts, on))
      return rows
    },
    async execute(sql, params, opts) {
      const { rowCount } = await once(opts, (client, on) => run(client, sql, params, opts, on))
      return { affected: rowCount }
    },
    ...(Cursor
      ? {
          async *stream(sql: string, params: readonly unknown[], opts?: DriverCallOptions) {
            const { client, on, close } = await lend(opts?.signal, open(opts?.signal))
            try {
              yield* rows(Cursor, client, sql, params, opts, on)
            } finally {
              const closing = close()
              if (!opts?.signal?.aborted) await closing
            }
          },
        }
      : {}),
    ...(copyFrom
      ? {
          copy: (sql: string, chunks: AsyncIterable<string>, opts?: DriverCallOptions) =>
            withSignal(
              opts?.signal,
              checkout(opts?.signal, (client, on) => load(copyFrom, client, sql, chunks, opts, on)),
            ),
        }
      : {}),
    async transaction<T>(
      fn: (tx: Driver) => Promise<T>,
      options: DriverTransactionOptions = {},
    ): Promise<T> {
      const begin = beginStatements("pg", options)
      const settings = setStatements("pg", options.settings)
      return checkout(options.signal, async (client, on) => {
        const send = async (sql: string, params: readonly unknown[] = []) => {
          names?.note(client, sql)
          try {
            return await client.query(sql, params)
          } catch (err) {
            on.discard()
            throw err
          }
        }
        if (names?.pending(client)) await names.flush(client)
        for (const sql of begin) await send(sql)
        if (options.signal?.aborted) {
          await send("ROLLBACK")
          throw abortError(options.signal)
        }
        let result: T
        try {
          for (const { sql, params } of settings) await send(sql, params)
          result = await fn(bind(client, on))
        } catch (err) {
          await on.settled()
          try {
            await send("ROLLBACK")
          } catch (rollbackError) {
            attachRollbackError(err, rollbackError)
          }
          throw err
        }
        await on.settled()
        assertCommitted(await send("COMMIT"))
        return result
      })
    },
    async pin<T>(fn: (conn: Driver) => Promise<T>, options: DriverPinOptions = {}): Promise<T> {
      return checkout(options.signal, (client, on) => fn(bind(client, on)))
    },
    async listen(channel, { signal, onMessage, onLost }) {
      const { client, on, close } = await open(signal)
      // Its next user would get the notifications of the channel.
      on.discard()
      client.on?.("notification", (message: { channel: string; payload?: string }) => {
        if (message.channel === channel) onMessage(message.payload ?? "")
      })
      client.on?.("error", onLost)
      client.on?.("end", () => onLost(new Error("Connection terminated unexpectedly")))
      try {
        await client.query(`LISTEN ${channelName(channel)}`)
      } catch (error) {
        await close()
        throw error
      }
      return close
    },
  }
}
