import { lease } from "../driver/lease.ts"
import type { Lease } from "../driver/lease.ts"
import { attachRollbackError } from "../driver/transaction.ts"
import type {
  Driver,
  DriverCallOptions,
  DriverTransactionOptions,
  ExecuteResult,
  Row,
} from "../driver/types.ts"
import { withSignal } from "../driver/types.ts"
import { ConnectionNotSupportedError, UnsupportedDriverFeatureError } from "../errors.ts"
import { ready } from "./ready.ts"
import { bindable, smallAsNumber, written } from "./sqlite-values.ts"

/** A statement as `@libsql/client` takes it. */
export interface LibsqlStatement {
  sql: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  args: any[]
}

/** What sumak reads of a `ResultSet` of `@libsql/client`. */
export interface LibsqlResult {
  readonly columns: readonly string[]
  readonly rows: readonly ArrayLike<unknown>[]
  readonly rowsAffected: number
  readonly lastInsertRowid: bigint | undefined
}

/** What sumak calls on a `Transaction` of `@libsql/client`. */
export interface LibsqlTransaction {
  execute(statement: LibsqlStatement): Promise<LibsqlResult>
  commit(): Promise<void>
  rollback(): Promise<void>
}

/** What sumak calls on a `Client` of `@libsql/client`, of its `web` entry too. */
export interface LibsqlClient {
  /** `"file"` for a database in this process, `"http"` or `"ws"` for a server. */
  readonly protocol: string
  execute(statement: LibsqlStatement): Promise<LibsqlResult>
  batch(statements: LibsqlStatement[], mode?: "write" | "deferred"): Promise<LibsqlResult[]>
  transaction(mode?: "write" | "deferred"): Promise<LibsqlTransaction>
  /** Closes the client; `db.close()` calls it. */
  close(): void
}

const NAME = "libsqlDriver"

/** By position: the client's row hides a column named `length` or `0` behind its own fields. */
function rowOf(columns: readonly string[], values: ArrayLike<unknown>): Row {
  const row: Row = {}
  for (const [i, column] of columns.entries()) {
    const value = values[i]
    row[column] = value instanceof ArrayBuffer ? new Uint8Array(value) : value
  }
  return smallAsNumber(row)
}

const rowsOf = ({ columns, rows }: LibsqlResult): Row[] =>
  rows.map((values) => rowOf(columns, values))

/** A local client reports 0 for a statement that returned rows. */
const resultOf = (sql: string, result: LibsqlResult): ExecuteResult =>
  result.columns.length > 0 && /\breturning\b/i.test(sql)
    ? { affected: result.rows.length }
    : written(sql, result.rowsAffected, result.lastInsertRowid)

/**
 * Adapt a `Client` of `@libsql/client` to sumak's {@link Driver}: a local file, `:memory:`, an
 * embedded replica or a libSQL server such as Turso. Create the client with `intMode: "bigint"`;
 * an integer a number holds still arrives as a number, and one past 2^53 is read exactly. With the
 * client's default a result that holds such an integer rejects, and `"string"` turns every integer
 * into text.
 *
 * ```ts
 * import { createClient } from "@libsql/client"
 * import { sumak } from "sumak"
 * import { libsqlDriver } from "sumak/drivers/libsql"
 * import { sqliteDialect } from "sumak/sqlite"
 *
 * const client = createClient({ url: "file:app.db", intMode: "bigint" })
 * const db = sumak({ dialect: sqliteDialect(), driver: libsqlDriver(client), schema })
 * const users = await db.selectFrom("users").select("id", "name").many()
 * ```
 *
 * One call runs at a time: while a transaction is open, a call on `db` waits for it, so use the
 * transaction's own object inside. `db.batch()` is the client's own `batch()`. The client cannot
 * stop a statement and has no cursors, so `timeoutMs` on a statement and `.stream()` are refused.
 * When a signal fires the call rejects at once, and a statement already sent still runs.
 *
 * `@libsql/client/web` and every `http:`, `ws:` or `libsql:` URL reach a server, which has these
 * differences: each statement outside a transaction runs on a connection of its own, so
 * `db.connection()` is refused and a `PRAGMA` or a temporary table does not outlive its statement.
 * The `web` entry has no `file:` and no `:memory:` databases.
 */
export function libsqlDriver(client: LibsqlClient): Driver {
  const says = {
    name: NAME,
    connection: "single",
    capabilities: {
      dialect: "sqlite",
      transactions: "interactive",
      savepoints: true,
      isolation: [],
      stream: false,
      cancel: "none",
      namedStatements: false,
      settings: false,
      copy: false,
    },
    errorInfo: (error) => {
      const { statementIndex } = error as { statementIndex?: unknown }
      return typeof statementIndex === "number" ? { batchIndex: statementIndex } : {}
    },
  } satisfies Partial<Driver>

  const bind = (on: Pick<LibsqlTransaction, "execute">, inFlight?: Lease): Driver => {
    const run = async (
      sql: string,
      params: readonly unknown[],
      options: DriverCallOptions | undefined,
    ): Promise<LibsqlResult> => {
      const signal = options?.signal
      await ready(signal, undefined)
      if (inFlight) await withSignal(signal, inFlight.settled())
      const sent = on.execute({ sql, args: bindable(params) })
      inFlight?.track(sent, sql)
      return withSignal(signal, sent)
    }
    return {
      ...says,
      query: async (sql, params, options) => rowsOf(await run(sql, params, options)),
      execute: async (sql, params, options) => resultOf(sql, await run(sql, params, options)),
    }
  }

  const transaction = async <T>(
    fn: (tx: Driver) => Promise<T>,
    { locking, signal }: DriverTransactionOptions,
  ): Promise<T> => {
    if (locking === "EXCLUSIVE") {
      throw new UnsupportedDriverFeatureError({
        driver: NAME,
        feature: "locking",
        message: `locking: "EXCLUSIVE" is not supported by ${NAME}; use "IMMEDIATE", the default`,
      })
    }
    await ready(signal, undefined)
    const tx = await client.transaction(locking === "DEFERRED" ? "deferred" : "write")
    const inFlight = lease()
    let value: T
    try {
      await ready(signal, undefined)
      value = await fn(bind(tx, inFlight))
    } catch (error) {
      await inFlight.settled()
      try {
        await tx.rollback()
      } catch (rollbackError) {
        attachRollbackError(error, rollbackError)
      }
      throw error
    }
    await inFlight.settled()
    await tx.commit()
    return value
  }

  const connection = { ...bind(client), transaction }
  return {
    ...connection,
    async pin(fn, { signal }) {
      if (client.protocol !== "file") {
        throw new ConnectionNotSupportedError(
          `${NAME} cannot pin a connection of a libSQL server: the client runs each statement on one of its own; use db.transaction()`,
        )
      }
      await ready(signal, undefined)
      return fn(connection)
    },
    async batch(statements, options) {
      await ready(options?.signal, undefined)
      const results = await withSignal(
        options?.signal,
        client.batch(
          statements.map(({ sql, params }) => ({ sql, args: bindable(params) })),
          "write",
        ),
      )
      return results.map((result, i) => {
        const { sql, returnsRows } = statements[i]!
        return returnsRows ? rowsOf(result) : resultOf(sql, result)
      })
    },
    async close() {
      client.close()
    },
  }
}
