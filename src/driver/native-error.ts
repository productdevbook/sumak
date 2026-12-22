import { SumakError } from "../errors.ts"
import type { DbErrorKind } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import { text } from "./error-readers.ts"
import type { ErrorReader } from "./error-readers.ts"
import type { Driver, DriverErrorInfo } from "./types.ts"

/** What an error of a database client says, the same shape for every client. */
export interface NativeError {
  readonly kind: DbErrorKind
  readonly nativeCode: string | number | undefined
  readonly constraint: string | undefined
  readonly table: string | undefined
  readonly columns: readonly string[] | undefined
}

/** The codes of Node.js, of postgres.js and of Bun.SQL. */
const NETWORK =
  /^(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|CONNECTION_(?:CLOSED|DESTROYED|ENDED)|CONNECT_TIMEOUT|ERR_(?:POSTGRES|MYSQL)_(?:CONNECTION_(?:CLOSED|FAILED|REFUSED|TIMEOUT)|(?:IDLE|LIFETIME)_TIMEOUT))$/

export const isNetworkCode = (code: unknown): code is string =>
  typeof code === "string" && NETWORK.test(code)

const READERS: Partial<Record<SQLDialect, ErrorReader>> = {}

/** Called by each dialect factory, so an application bundles the reader of its own database only. */
export function readErrorsWith(dialect: SQLDialect, reader: ErrorReader): void {
  READERS[dialect] = reader
}

export function readNativeError(driver: Driver, error: unknown): NativeError {
  const { dialect } = driver.capabilities
  const reader = READERS[dialect]
  const fields = (typeof error === "object" && error !== null ? error : {}) as Readonly<
    Record<string, unknown>
  >
  const message = text(fields.message) ?? ""
  let given: DriverErrorInfo = {}
  try {
    given = driver.errorInfo?.(error) ?? given
  } catch {
    // Reading an error must not replace it.
  }
  const nativeCode = given.nativeCode ?? reader?.codeOf(fields, message)
  const kind = isNetworkCode(nativeCode)
    ? "connection"
    : (reader?.kindOf(nativeCode, message) ?? "unknown")
  const names = reader?.namesOf(kind, fields, message)
  return {
    kind,
    nativeCode,
    constraint: given.constraint ?? names?.constraint,
    table: given.table ?? names?.table,
    columns: given.column === undefined ? names?.columns : [given.column],
  }
}

/**
 * Whether the server may have ended the transaction with this failure. MySQL and MariaDB roll
 * the whole transaction back on a deadlock, and on 1205 under `innodb_rollback_on_timeout`; the
 * next statement would commit on its own.
 */
export function endsTransaction(driver: Driver, error: unknown): boolean {
  if (error instanceof SumakError) return false
  const { kind, nativeCode } = readNativeError(driver, error)
  if (kind === "deadlock" || kind === "serialization") return true
  return driver.capabilities.dialect === "mysql" && nativeCode === 1205
}
