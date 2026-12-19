import { lease } from "../driver/lease.ts"
import type { Lease } from "../driver/lease.ts"
import { attachRollbackError, beginStatements } from "../driver/transaction.ts"
import type {
  Driver,
  DriverCallOptions,
  DriverPinOptions,
  DriverTransactionOptions,
  ExecuteResult,
  Row,
} from "../driver/types.ts"
import { AbortError, withSignal } from "../driver/types.ts"
import { TransactionRolledBackError } from "../errors.ts"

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
  }
  options?: unknown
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
export function pgDriver(pool: PgPool | PgQueryable): Driver {
  const run = async (
    client: PgQueryable,
    sql: string,
    params: readonly unknown[],
    opts: DriverCallOptions | undefined,
    on?: Lease,
  ): Promise<{ rows: Row[]; rowCount: number }> => {
    // node-postgres has no per-request cancellation on its public API, so the query is raced
    // against the signal; the connection finishes the statement in the background.
    const types = textTypes(client)
    const sent =
      opts?.statementName === undefined && types === undefined
        ? client.query(sql, params)
        : client.query({
            ...(opts?.statementName === undefined ? {} : { name: opts.statementName }),
            text: sql,
            values: params,
            ...(types === undefined ? {} : { types }),
          })
    on?.track(sent, sql)
    const inflight = sent.then((r) => {
      if (sql === "COMMIT") assertCommitted(r)
      return { rows: r.rows, rowCount: r.rowCount ?? 0 }
    })
    return withSignal(opts?.signal, inflight)
  }

  const bind = (client: PgQueryable, on?: Lease): Driver => ({
    async query(sql, params, opts) {
      const { rows } = await run(client, sql, params, opts, on)
      return rows
    },
    async execute(sql, params, opts) {
      const { rowCount } = await run(client, sql, params, opts, on)
      return { affected: rowCount } satisfies ExecuteResult
    },
  })

  const base = bind(pool)

  if (!("connect" in pool) || typeof pool.connect !== "function" || "processID" in pool) {
    return { ...base, connection: "single" }
  }
  const source = pool as PgPool

  const checkout = async <T>(
    signal: AbortSignal | undefined,
    use: (client: PgClient, on: Lease) => Promise<T>,
  ): Promise<T> => {
    if (signal?.aborted) throw new AbortError()
    const client = await source.connect()
    const on = lease(signal)
    try {
      if (signal?.aborted) throw new AbortError()
      return await use(client, on)
    } finally {
      if (await on.finish()) client.release(true)
      else client.release()
    }
  }

  return {
    ...base,
    connection: "pooled",
    async transaction<T>(
      fn: (tx: Driver) => Promise<T>,
      options: DriverTransactionOptions = {},
    ): Promise<T> {
      const begin = beginStatements("pg", options)
      return checkout(options.signal, async (client, on) => {
        const send = async (sql: string) => {
          try {
            return await client.query(sql, [])
          } catch (err) {
            on.discard()
            throw err
          }
        }
        for (const sql of begin) await send(sql)
        if (options.signal?.aborted) {
          await send("ROLLBACK")
          throw new AbortError()
        }
        let result: T
        try {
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
  }
}
