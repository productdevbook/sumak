import { isNetworkCode } from "../driver/native-error.ts"
import type {
  BatchStatement,
  Driver,
  DriverErrorInfo,
  IsolationLevel,
  Row,
} from "../driver/types.ts"
import { withSignal } from "../driver/types.ts"
import { InvalidConfigError } from "../errors.ts"
import { pgReader } from "./pg-read.ts"
import { pgText } from "./pg-text.ts"
import { ready } from "./ready.ts"

/** What sumak calls on the function `neon()` returns. */
export interface NeonHttpClient {
  query(
    text: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    params?: any[],
    options?: NeonHttpQueryOptions,
  ): PromiseLike<unknown>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  transaction(queries: any[], options?: NeonHttpBatchOptions): Promise<unknown>
}

/** The options sumak gives one query. */
export interface NeonHttpQueryOptions {
  arrayMode: false
  fullResults: true
  types: { getTypeParser(oid: number): (text: string) => unknown }
  fetchOptions?: { signal: AbortSignal }
}

/** The options sumak gives a batch; one that was not asked for is left to `neon()`. */
export interface NeonHttpBatchOptions {
  isolationLevel?: "ReadUncommitted" | "ReadCommitted" | "RepeatableRead" | "Serializable"
  readOnly?: boolean
  deferrable?: boolean
  fetchOptions?: { signal: AbortSignal }
}

interface Answer {
  readonly rows: Row[]
  readonly rowCount: number | null
}

const LEVELS: Partial<Record<IsolationLevel, NeonHttpBatchOptions["isolationLevel"]>> = {
  "READ UNCOMMITTED": "ReadUncommitted",
  "READ COMMITTED": "ReadCommitted",
  "REPEATABLE READ": "RepeatableRead",
  SERIALIZABLE: "Serializable",
}

const RESULT = {
  arrayMode: false,
  fullResults: true,
  types: { getTypeParser: pgReader },
} satisfies NeonHttpQueryOptions

/** SQLSTATE of a lost connection, for a request that got no answer. */
const CONNECTION_FAILURE = "08006"

function codeOf(error: unknown): string | undefined {
  const { code, cause } = (error ?? {}) as { code?: unknown; cause?: { code?: unknown } | null }
  return [code, cause?.code].find(isNetworkCode)
}

/** `neon()` quotes a connection string it cannot read, with the password in it. */
function hidePassword(error: unknown): never {
  if (
    error instanceof Error &&
    error.message.startsWith("Database connection string provided to neon() is not a valid URL")
  ) {
    throw new InvalidConfigError(
      "the connection string given to neon() is not a valid URL; percent-encode the special characters of its password",
    )
  }
  throw error
}

/**
 * A query of `neon()` is sent when it is awaited. One a wrapper has already sent may reject before
 * the batch does, and Node ends the process on a rejection nobody handles.
 */
function handled(query: PromiseLike<unknown>): PromiseLike<unknown> {
  if (query instanceof Promise) query.catch(() => {})
  return query
}

/**
 * Adapt the function `neon()` of `@neondatabase/serverless` to sumak's {@link Driver}. Every
 * statement is one HTTP request, and `db.batch()` is one request that runs as a transaction.
 *
 * There is no connection to keep: `db.transaction()`, `db.connection()` and `.stream()` throw
 * `UnsupportedDriverFeatureError` or `ConnectionNotSupportedError` and send nothing. A signal or a
 * time limit ends the request; Neon does not promise that the statement stops with it.
 *
 * ```ts
 * import { neon } from "@neondatabase/serverless"
 * import { sumak } from "sumak"
 * import { neonHttpDriver } from "sumak/drivers/neon-http"
 * import { pgDialect } from "sumak/pg"
 *
 * const sql = neon(process.env.DATABASE_URL!)
 * const db = sumak({ dialect: pgDialect(), driver: neonHttpDriver(sql), schema })
 * const [, posts] = await db.batch([
 *   db.insertInto("posts").values({ userId: 1, title: "Hello" }),
 *   db.selectFrom("posts").select("id", "title"),
 * ])
 * ```
 */
export function neonHttpDriver(sql: NeonHttpClient): Driver {
  const request = (signal: AbortSignal | undefined): { fetchOptions?: { signal: AbortSignal } } =>
    signal ? { fetchOptions: { signal } } : {}

  const queryOf = (
    text: string,
    params: readonly unknown[],
    signal?: AbortSignal,
  ): PromiseLike<unknown> => sql.query(text, params.map(pgText), { ...RESULT, ...request(signal) })

  const run = async (
    text: string,
    params: readonly unknown[],
    signal: AbortSignal | undefined,
  ): Promise<Answer> => {
    await ready(signal, undefined)
    const send = async () => queryOf(text, params, signal)
    return (await withSignal(signal, send().catch(hidePassword))) as Answer
  }

  return {
    name: "neonHttpDriver",
    connection: "pooled",
    capabilities: {
      dialect: "pg",
      transactions: "batch",
      savepoints: false,
      isolation: ["READ UNCOMMITTED", "READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"],
      stream: false,
      cancel: "local",
      namedStatements: false,
      settings: false,
      copy: false,
    },
    async query(text, params, options) {
      return (await run(text, params, options?.signal)).rows
    },
    async execute(text, params, options) {
      return { affected: (await run(text, params, options?.signal)).rowCount ?? 0 }
    },
    async batch(statements: readonly BatchStatement[], options = {}) {
      const { signal, isolation, readOnly, deferrable } = options
      await ready(signal, undefined)
      const level = isolation && LEVELS[isolation]
      const send = async () =>
        sql.transaction(
          statements.map(({ sql: text, params }) => handled(queryOf(text, params))),
          {
            ...(level === undefined ? {} : { isolationLevel: level }),
            ...(readOnly === undefined ? {} : { readOnly }),
            ...(deferrable === undefined ? {} : { deferrable }),
            ...request(signal),
          },
        )
      const answers = (await withSignal(signal, send().catch(hidePassword))) as Answer[]
      return answers.map(({ rows, rowCount }, i) =>
        statements[i]!.returnsRows ? rows : { affected: rowCount ?? 0 },
      )
    },
    errorInfo(error): DriverErrorInfo {
      const source = (error as { sourceError?: unknown } | null | undefined)?.sourceError
      if (source === undefined || source === null) return {}
      return { nativeCode: codeOf(source) ?? CONNECTION_FAILURE }
    },
  }
}
