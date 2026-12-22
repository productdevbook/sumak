import { setStatements } from "../driver/settings.ts"
import { beginStatements } from "../driver/transaction.ts"
import type { Driver, DriverCallOptions, Row } from "../driver/types.ts"
import { TransactionRolledBackError } from "../errors.ts"
import { once } from "./init.ts"
import { channelName } from "./listen.ts"
import { ready } from "./ready.ts"

/** What sumak calls on a PGlite instance and on the transaction it hands out. */
export interface PgliteQueryable {
  query(
    sql: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    params?: any[],
    options?: { parsers?: Record<number, (value: string) => unknown> },
  ): Promise<{ rows: unknown[]; affectedRows?: number }>
}

/** What sumak calls on a `PGlite` instance. */
export interface PgliteDatabase extends PgliteQueryable {
  transaction<T>(fn: (tx: PgliteQueryable) => Promise<T>): Promise<T>
  /** Closes the database; `db.close()` calls it. */
  close?(): unknown
  listen?(channel: string, callback: (payload: string) => void): Promise<unknown>
  unlisten?(channel: string, callback?: (payload: string) => void): Promise<void>
  /** Every notification, with the channel as PostgreSQL names it. */
  onNotification?(callback: (channel: string, payload: string) => void): () => void
}

/**
 * How the driver sets the database up.
 *
 * ```ts
 * import { PGlite } from "@electric-sql/pglite"
 * import { pgliteDriver } from "sumak/drivers/pglite"
 * import type { PgliteDriverOptions } from "sumak/drivers/pglite"
 *
 * const options: PgliteDriverOptions<PGlite> = {
 *   init: (pg) => pg.exec("SET search_path TO app, public"),
 * }
 * const driver = pgliteDriver(new PGlite(), options)
 * ```
 */
export interface PgliteDriverOptions<Pg extends PgliteDatabase = PgliteDatabase> {
  /** Runs once, before the first statement. When it fails, that statement fails and the next retries. */
  init?(pg: Pg): unknown
}

const asText = (value: string): string => value

/** `timestamp`, `date` and their arrays stay text: PGlite would read them in the local time zone. */
const PARSERS = { 1082: asText, 1114: asText, 1115: asText, 1182: asText }

/** SQLSTATE of a statement in a transaction where an earlier one failed. */
const IN_FAILED_TRANSACTION = "25P02"

/**
 * Adapt a `PGlite` instance to sumak's {@link Driver}. PGlite is one connection in this process:
 * a transaction holds it, and every other call waits until it ends. PGlite cannot interrupt a
 * statement, so `timeoutMs` on one is refused, and it has no cursors, so `.stream()` is too.
 *
 * ```ts
 * import { PGlite } from "@electric-sql/pglite"
 * import { sumak } from "sumak"
 * import { pgliteDriver } from "sumak/drivers/pglite"
 * import { pgDialect } from "sumak/pg"
 *
 * const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(new PGlite()), schema })
 * const users = await db.selectFrom("users").select("id", "name").many()
 * ```
 *
 * Inside `db.transaction()` use the transaction's own object: a call on `db` or on the PGlite
 * instance waits for the transaction, and the transaction for the call.
 */
export function pgliteDriver<Pg extends PgliteDatabase>(
  pg: Pg,
  options: PgliteDriverOptions<Pg> = {},
): Driver {
  const setUp = once(options.init?.bind(options), (connection: Pg) => connection)
  const listens = pg.listen && pg.unlisten && pg.onNotification

  const says = {
    name: "pgliteDriver",
    connection: "single",
    capabilities: {
      dialect: "pg",
      transactions: "interactive",
      savepoints: true,
      isolation: ["READ UNCOMMITTED", "READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"],
      stream: false,
      cancel: "none",
      namedStatements: false,
      settings: true,
      copy: false,
      ...(listens ? { listen: true } : {}),
    },
  } satisfies Pick<Driver, "name" | "connection" | "capabilities">

  const start = async (signal: AbortSignal | undefined): Promise<void> => {
    await ready(signal, undefined)
    if (!setUp) return
    await setUp(pg)
    await ready(signal, undefined)
  }

  const bind = (
    on: PgliteQueryable,
    before: (options: DriverCallOptions | undefined) => Promise<void>,
    failed?: () => void,
  ): Driver => {
    const run = async (
      sql: string,
      params: readonly unknown[],
      options: DriverCallOptions | undefined,
    ) => {
      await before(options)
      try {
        return await on.query(sql, [...params], { parsers: PARSERS })
      } catch (error) {
        failed?.()
        throw error
      }
    }
    return {
      ...says,
      async query(sql, params, options) {
        return (await run(sql, params, options)).rows as Row[]
      },
      async execute(sql, params, options) {
        return { affected: (await run(sql, params, options)).affectedRows ?? 0 }
      },
    }
  }

  return {
    ...bind(pg, (options) => start(options?.signal)),
    async transaction(fn, options) {
      const modes = beginStatements("pg", options)[0]!.slice("BEGIN".length)
      const settings = setStatements("pg", options.settings)
      const { signal } = options
      await start(signal)
      return pg.transaction(async (tx) => {
        await ready(signal, undefined)
        if (modes !== "") await tx.query(`SET TRANSACTION${modes}`)
        for (const { sql, params } of settings) await tx.query(sql, [...params])
        let failed = false
        const conn = bind(
          tx,
          (options) => ready(options?.signal, undefined),
          () => {
            failed = true
          },
        )
        const value = await fn(conn)
        if (failed) await assertUsable(tx)
        return value
      })
    },
    ...(listens
      ? ({
          async listen(channel, { signal, onMessage }) {
            await start(signal)
            // PGlite reads a channel as SQL and drops the quotes in the function it returns.
            const quoted = channelName(channel)
            const own = (): void => {}
            const off = pg.onNotification!((name, payload) => {
              if (name === channel) onMessage(payload)
            })
            try {
              await pg.listen!(quoted, own)
            } catch (error) {
              off()
              throw error
            }
            return async () => {
              off()
              // Waits for the transaction on the only connection, which may be waiting for this.
              pg.unlisten!(quoted, own).catch(() => {})
            }
          },
        } satisfies Pick<Driver, "listen">)
      : {}),
    ...(typeof pg.close === "function"
      ? {
          close: async () => {
            await pg.close!()
          },
        }
      : {}),
  }
}

/** PostgreSQL answers COMMIT after a failed statement with a ROLLBACK; PGlite 0.3 does not say so. */
async function assertUsable(tx: PgliteQueryable): Promise<void> {
  try {
    await tx.query("SELECT 1")
  } catch (error) {
    if ((error as { code?: unknown }).code !== IN_FAILED_TRANSACTION) throw error
    throw new TransactionRolledBackError()
  }
}
