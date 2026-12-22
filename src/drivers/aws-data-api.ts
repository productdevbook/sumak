import { isNetworkCode } from "../driver/native-error.ts"
import { setStatements } from "../driver/settings.ts"
import { attachRollbackError, beginStatements } from "../driver/transaction.ts"
import type {
  Driver,
  DriverCallOptions,
  DriverErrorInfo,
  DriverTransactionOptions,
  Row,
} from "../driver/types.ts"
import { withSignal } from "../driver/types.ts"
import { TransactionRolledBackError } from "../errors.ts"
import { dataApiRows, dataApiStatement } from "./data-api-values.ts"
import type { DataApiColumn, DataApiField, DataApiNamedParameter } from "./data-api-values.ts"
import { ready } from "./ready.ts"

export type {
  DataApiArray,
  DataApiColumn,
  DataApiField,
  DataApiNamedParameter,
  DataApiParameterValue,
} from "./data-api-values.ts"

/**
 * The database {@link dataApiDriver} sends its statements to.
 *
 * ```ts
 * import type { DataApiOptions } from "sumak/drivers/aws-data-api"
 *
 * const options: DataApiOptions = {
 *   resourceArn: "arn:aws:rds:eu-west-1:123456789012:cluster:app",
 *   secretArn: "arn:aws:secretsmanager:eu-west-1:123456789012:secret:app",
 *   database: "app",
 * }
 * ```
 */
export interface DataApiOptions {
  /** The ARN of the Aurora PostgreSQL cluster. */
  readonly resourceArn: string
  /** The ARN of the Secrets Manager secret with the name and the password of the database user. */
  readonly secretArn: string
  readonly database?: string
}

/** What sumak gives `executeStatement()`. */
export interface DataApiStatement {
  resourceArn: string
  secretArn: string
  database?: string
  sql: string
  parameters: DataApiNamedParameter[]
  includeResultMetadata: true
  resultSetOptions: { decimalReturnType: "STRING"; longReturnType: "STRING" }
  transactionId?: string
}

/** What sumak reads of the answer to `executeStatement()`. */
export interface DataApiResult {
  readonly records?: readonly (readonly DataApiField[])[] | undefined
  readonly columnMetadata?: readonly DataApiColumn[] | undefined
  readonly numberOfRecordsUpdated?: number | undefined
}

/** What sumak gives `commitTransaction()` and `rollbackTransaction()`. */
export interface DataApiTransactionEnd {
  resourceArn: string
  secretArn: string
  transactionId: string
}

/** The second argument of every call of the client. */
export interface DataApiCallOptions {
  abortSignal?: AbortSignal
}

/** What sumak calls on an `RDSData` of `@aws-sdk/client-rds-data`. */
export interface DataApiClient {
  executeStatement(input: DataApiStatement, options?: DataApiCallOptions): Promise<DataApiResult>
  beginTransaction(input: {
    resourceArn: string
    secretArn: string
    database?: string
  }): Promise<{ readonly transactionId?: string | undefined }>
  commitTransaction(input: DataApiTransactionEnd): Promise<unknown>
  rollbackTransaction(input: DataApiTransactionEnd): Promise<unknown>
  destroy?(): void
}

/** SQLSTATE of the exceptions that do not come from PostgreSQL. */
const CODES: Readonly<Record<string, string>> = {
  StatementTimeoutException: "57014",
  DatabaseResumingException: "57P03",
  DatabaseUnavailableException: "57P03",
  ServiceUnavailableError: "57P03",
  TimeoutError: "08006",
}

const ignore = (): void => {}

/** The Data API gives the error of PostgreSQL as one text, with the SQLSTATE at its end. */
function errorInfo(error: unknown): DriverErrorInfo {
  const { name, message, code, cause } = (error ?? {}) as {
    name?: unknown
    message?: unknown
    code?: unknown
    cause?: { code?: unknown } | null
  }
  const text = typeof message === "string" ? message : ""
  const sqlState = /\bSQLState: ([0-9A-Z]{5})\b(?![\s\S]*\bSQLState: )/.exec(text)?.[1]
  const nativeCode =
    sqlState ??
    [code, cause?.code].find(isNetworkCode) ??
    (typeof name === "string" && Object.hasOwn(CODES, name) ? CODES[name] : undefined)
  if (!sqlState?.startsWith("23")) return { nativeCode }
  // What follows quotes values of the row, which may look like the name of anything.
  const [summary = "", detail = ""] = text.split(/\s*;?\s*\bDetail: /, 2)
  const nameAfter = (words: string): string | undefined =>
    [...summary.matchAll(new RegExp(`\\b(?:${words}) "([^"]+)"`, "g"))].at(-1)?.[1]
  return {
    nativeCode,
    constraint: nameAfter("constraint"),
    table: nameAfter("table|relation"),
    column: nameAfter("column") ?? /^Key \(([^(),"\s]+)\)=/.exec(detail)?.[1],
  }
}

/**
 * Adapt the `RDSData` client of `@aws-sdk/client-rds-data` to sumak's {@link Driver}: Aurora
 * PostgreSQL over HTTPS, without a connection of your own.
 *
 * ```ts
 * import { RDSData } from "@aws-sdk/client-rds-data"
 * import { sumak } from "sumak"
 * import { dataApiDriver } from "sumak/drivers/aws-data-api"
 * import { pgDialect } from "sumak/pg"
 *
 * const driver = dataApiDriver(new RDSData({}), {
 *   resourceArn: process.env.CLUSTER_ARN!,
 *   secretArn: process.env.SECRET_ARN!,
 *   database: "app",
 * })
 * const db = sumak({ dialect: pgDialect(), driver, schema })
 * const users = await db.selectFrom("users").select("id", "name").many()
 * ```
 *
 * The Data API gives every parameter a type, so sumak casts one that meets a column to the type of
 * the column (`$1::uuid`). A text in a `sql` template stays `text`: write `${id}::uuid` there.
 *
 * `db.transaction()` takes the isolation levels and settings of PostgreSQL. A statement that fails
 * ends its transaction in the service, so there are no savepoints: a nested `trx.transaction()` is
 * refused, as are `.stream()` and `db.connection()`. A signal or a time limit rejects the call, and
 * the statement may still run to its end. The service allows 1 MiB for one result, and three
 * minutes between two statements of a transaction. `db.close()` destroys the client.
 */
export function dataApiDriver(client: DataApiClient, options: DataApiOptions): Driver {
  const { resourceArn, secretArn, database } = options
  const secret = { resourceArn, secretArn }
  const target = { ...secret, ...(database === undefined ? {} : { database }) }
  const says = {
    name: "dataApiDriver",
    capabilities: {
      dialect: "pg",
      transactions: "interactive",
      savepoints: false,
      isolation: ["READ UNCOMMITTED", "READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"],
      stream: false,
      cancel: "local",
      namedStatements: false,
      settings: true,
      copy: false,
      castParams: true,
    },
    errorInfo,
  } satisfies Pick<Driver, "name" | "capabilities" | "errorInfo">

  const send = async (
    sql: string,
    params: readonly unknown[],
    more: { transactionId?: string; abortSignal?: AbortSignal },
  ): Promise<DataApiResult> => {
    const { transactionId, abortSignal } = more
    const { text, parameters } = dataApiStatement(sql, params)
    const input: DataApiStatement = {
      ...target,
      sql: text,
      parameters,
      includeResultMetadata: true,
      resultSetOptions: { decimalReturnType: "STRING", longReturnType: "STRING" },
      ...(transactionId === undefined ? {} : { transactionId }),
    }
    return client.executeStatement(input, abortSignal === undefined ? {} : { abortSignal })
  }

  type Send = (
    sql: string,
    params: readonly unknown[],
    signal: AbortSignal | undefined,
  ) => Promise<DataApiResult>

  const bind = (run: Send): Pick<Driver, "query" | "execute"> => {
    const answer = async (
      sql: string,
      params: readonly unknown[],
      opts: DriverCallOptions | undefined,
    ): Promise<DataApiResult> => {
      await ready(opts?.signal, undefined)
      return withSignal(opts?.signal, run(sql, params, opts?.signal))
    }
    return {
      async query(sql, params, opts): Promise<Row[]> {
        const { records, columnMetadata } = await answer(sql, params, opts)
        return dataApiRows(records, columnMetadata)
      },
      async execute(sql, params, opts) {
        const { records, numberOfRecordsUpdated } = await answer(sql, params, opts)
        // The service counts no row of a statement with RETURNING.
        return { affected: records?.length || (numberOfRecordsUpdated ?? 0) }
      },
    }
  }

  const { destroy } = client
  return {
    ...says,
    connection: "pooled",
    ...bind((sql, params, signal) =>
      send(sql, params, signal === undefined ? {} : { abortSignal: signal }),
    ),
    async transaction<T>(
      fn: (tx: Driver) => Promise<T>,
      opts: DriverTransactionOptions = {},
    ): Promise<T> {
      const modes = beginStatements("pg", opts)[0]!.slice("BEGIN".length)
      const settings = setStatements("pg", opts.settings)
      const { signal } = opts
      await ready(signal, undefined)
      const begun = (async () => {
        const { transactionId } = await client.beginTransaction(target)
        return { ...secret, transactionId: transactionId! }
      })()
      let transaction: DataApiTransactionEnd
      try {
        transaction = await withSignal(signal, begun)
      } catch (error) {
        if (signal?.aborted) void begun.then((t) => client.rollbackTransaction(t)).catch(ignore)
        throw error
      }
      let failed = false
      let last: Promise<unknown> = Promise.resolve()
      // The service refuses a request while a statement of the transaction runs, so each waits for the
      // one before it, and a request that was sent is not aborted.
      const conn = bind((sql, params, own) => {
        const sent = last.then(async (): Promise<DataApiResult> => {
          if (own?.aborted) return {}
          try {
            return await send(sql, params, { transactionId: transaction.transactionId })
          } catch (error) {
            failed = true
            throw error
          }
        })
        last = sent.catch(ignore)
        return sent
      })
      const rollback = async (): Promise<unknown> => {
        await last
        return client.rollbackTransaction(transaction)
      }
      let value: T
      try {
        const own = signal === undefined ? {} : { signal }
        if (modes !== "") await conn.execute(`SET TRANSACTION${modes}`, [], own)
        for (const { sql, params } of settings) await conn.execute(sql, params, own)
        value = await fn({ ...says, connection: "single", ...conn })
        await last
        if (failed) throw new TransactionRolledBackError()
      } catch (error) {
        const ended = rollback().catch((rollbackError: unknown) => {
          // The service has ended a transaction whose statement failed.
          if (!failed) attachRollbackError(error, rollbackError)
        })
        if (!signal?.aborted) await ended
        throw error
      }
      await client.commitTransaction(transaction)
      return value
    },
    ...(typeof destroy === "function"
      ? {
          async close() {
            destroy.call(client)
          },
        }
      : {}),
  }
}
