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
import { SumakError } from "../errors.ts"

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
  name: string
  text: string
  values?: readonly unknown[]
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
  throw new SumakError(
    "COMMIT was rolled back by the server because an earlier statement in this transaction failed",
  )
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
 *
 * const pool = new Pool({ connectionString: process.env.DATABASE_URL })
 * const db = sumak({ dialect: pgDialect(), driver: pgDriver(pool), tables })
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
    const sent =
      opts?.statementName === undefined
        ? client.query(sql, params)
        : client.query({ name: opts.statementName, text: sql, values: params })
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
