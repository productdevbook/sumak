import type {
  DataApiArray,
  DataApiClient,
  DataApiField,
  DataApiNamedParameter,
  DataApiResult,
} from "../../src/drivers/aws-data-api.ts"
import { parseArrayLiteral } from "../../src/schema/codec.ts"
import { livePorts } from "./live-server.ts"

interface Connection {
  query(config: unknown): Promise<{
    command: string
    rowCount: number | null
    fields: { name: string; dataTypeID: number }[]
    rows: (string | null)[][]
  }>
  release(): void
}

const asText = { getTypeParser: () => (text: string) => text }

/** An exception as the SDK throws it. */
export function exception(name: string, message: string): Error {
  return Object.assign(new Error(message), { name })
}

/** The type the service gives a parameter; a server that has to guess would hide a missing cast. */
function typed({ value }: DataApiNamedParameter): [value: unknown, type: string] {
  if ("booleanValue" in value) return [value.booleanValue, "::boolean"]
  if ("longValue" in value) return [value.longValue, "::bigint"]
  if ("blobValue" in value) return [value.blobValue, "::bytea"]
  if ("stringValue" in value) return [value.stringValue, "::text"]
  return [null, ""]
}

const NAMES = /'(?:[^']|'')*'|"(?:[^"]|"")*"|::|:([A-Za-z_]\w*)/g

function positional(sql: string, parameters: readonly DataApiNamedParameter[]) {
  const text = sql.replace(NAMES, (found: string, name: string | undefined) => {
    if (name === undefined) return found
    const at = parameters.findIndex((parameter) => parameter.name === name)
    if (at < 0) throw exception("BadRequestException", `Cannot find parameter: ${name}`)
    return `($${at + 1}${typed(parameters[at]!)[1]})`
  })
  return { text, values: parameters.map((parameter) => typed(parameter)[0]) }
}

function scalarOf(text: string, type: string): DataApiField {
  switch (type) {
    case "bool":
      return { booleanValue: text === "t" }
    case "float4":
    case "float8":
      return { doubleValue: Number(text) }
    case "bytea":
      return {
        blobValue: Uint8Array.from(text.slice(2).match(/../g) ?? [], (byte) =>
          Number.parseInt(byte, 16),
        ),
      }
    case "timestamptz":
      return { stringValue: text.replace(/\+00$/, "") }
    default:
      return { stringValue: text }
  }
}

function arrayOf(list: readonly unknown[], type: string): DataApiArray {
  if (type === "uuid") {
    throw exception("UnsupportedResultException", "The result contains the unsupported type _uuid")
  }
  if (list.some(Array.isArray)) {
    return { arrayValues: list.map((item) => arrayOf(item as unknown[], type)) }
  }
  const map = <T>(read: (text: string) => T) =>
    list.map((item) => (item === null ? null : read(item as string)))
  if (type === "bool") return { booleanValues: map((text) => text === "t") }
  if (/^int[248]$/.test(type)) return { longValues: map(Number) }
  if (/^float[48]$/.test(type)) return { doubleValues: map(Number) }
  return { stringValues: map((text) => text) }
}

function fieldOf(text: string | null, type: string): DataApiField {
  if (text === null) return { isNull: true }
  if (!type.startsWith("_")) return scalarOf(text, type)
  return { arrayValue: arrayOf(parseArrayLiteral("array", text), type.slice(1)) }
}

function databaseError(error: unknown): Error {
  const { message, code, detail } = error as { message: string; code?: string; detail?: string }
  if (code === undefined) return error as Error
  const more = detail === undefined ? "" : `\n  Detail: ${detail}`
  return exception("DatabaseErrorException", `ERROR: ${message}${more}; SQLState: ${code}`)
}

/**
 * Answers the calls of `RDSData` as the RDS Data API does, with the PostgreSQL server of the live
 * tests behind it: parameters come with a type, a failed statement ends its transaction, and one
 * that is busy refuses the next. It follows the documentation of the service; it is not AWS.
 */
export async function dataApiEndpoint(
  database: string,
): Promise<{ readonly client: DataApiClient; close(): Promise<void> }> {
  const { default: pg } = (await import("pg" as string)) as {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    default: { Pool: new (config: unknown) => any }
  }
  const pool = new pg.Pool({
    host: "127.0.0.1",
    port: livePorts.pg,
    user: "postgres",
    password: "sumak",
    database,
    max: 12,
    options: "-c TimeZone=UTC",
  })
  const types = new Map<number, string>()
  const open = new Map<string, { readonly on: Connection; busy: boolean }>()
  let count = 0

  const run = async (
    on: Connection,
    sql: string,
    parameters: readonly DataApiNamedParameter[],
  ): Promise<DataApiResult> => {
    const result = await on.query({
      ...positional(sql, parameters),
      rowMode: "array",
      types: asText,
    })
    const { fields, rows, rowCount, command } = result
    if (fields.some(({ dataTypeID }) => !types.has(dataTypeID))) {
      const all = await on.query({
        text: "SELECT oid, typname FROM pg_type",
        rowMode: "array",
        types: asText,
      })
      for (const [oid, typname] of all.rows) types.set(Number(oid), typname!)
    }
    if (fields.length > 0) {
      const columns = fields.map((field) => ({
        name: field.name,
        label: field.name,
        typeName: types.get(field.dataTypeID)!,
      }))
      return {
        records: rows.map((row) => row.map((text, i) => fieldOf(text, columns[i]!.typeName))),
        columnMetadata: columns,
        numberOfRecordsUpdated: 0,
      }
    }
    const writes = ["INSERT", "UPDATE", "DELETE", "MERGE"].includes(command)
    return { numberOfRecordsUpdated: writes ? (rowCount ?? 0) : 0 }
  }

  const transactionOf = (id: string) => {
    const found = open.get(id)
    if (!found) throw exception("TransactionNotFoundException", `Transaction ${id} is not found`)
    if (found.busy) {
      throw exception("DatabaseErrorException", "Transaction is still running a query")
    }
    return found
  }

  const end = async (id: string, how: "COMMIT" | "ROLLBACK"): Promise<void> => {
    const { on } = transactionOf(id)
    open.delete(id)
    try {
      await on.query(how)
    } catch (error) {
      throw databaseError(error)
    } finally {
      on.release()
    }
  }

  const execute = async (
    sql: string,
    parameters: readonly DataApiNamedParameter[],
    id: string | undefined,
  ): Promise<DataApiResult> => {
    if (id === undefined) {
      const on = (await pool.connect()) as Connection
      try {
        return await run(on, sql, parameters)
      } catch (error) {
        throw databaseError(error)
      } finally {
        on.release()
      }
    }
    const transaction = transactionOf(id)
    transaction.busy = true
    try {
      return await run(transaction.on, sql, parameters)
    } catch (error) {
      transaction.busy = false
      await end(id, "ROLLBACK")
      throw databaseError(error)
    } finally {
      transaction.busy = false
    }
  }

  const client: DataApiClient = {
    executeStatement({ sql, parameters, transactionId }, { abortSignal } = {}) {
      const answer = execute(sql, parameters, transactionId)
      if (abortSignal === undefined) return answer
      return new Promise((resolve, reject) => {
        const stop = () => reject(exception("AbortError", "Request aborted"))
        abortSignal.addEventListener("abort", stop, { once: true })
        answer.then(resolve, reject)
      })
    },
    async beginTransaction() {
      const on = (await pool.connect()) as Connection
      await on.query("BEGIN")
      const transactionId = `transaction-${++count}`
      open.set(transactionId, { on, busy: false })
      return { transactionId }
    },
    commitTransaction: ({ transactionId }) => end(transactionId, "COMMIT"),
    rollbackTransaction: ({ transactionId }) => end(transactionId, "ROLLBACK"),
  }
  return { client, close: () => pool.end() }
}
