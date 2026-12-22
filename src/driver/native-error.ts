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

const NETWORK: ReadonlySet<string | number | undefined> = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  // postgres.js
  "CONNECTION_CLOSED",
  "CONNECTION_DESTROYED",
  "CONNECTION_ENDED",
  "CONNECT_TIMEOUT",
  // Bun.SQL
  ...["POSTGRES", "MYSQL"].flatMap((name) =>
    [
      "CONNECTION_CLOSED",
      "CONNECTION_FAILED",
      "CONNECTION_REFUSED",
      "CONNECTION_TIMEOUT",
      "IDLE_TIMEOUT",
      "LIFETIME_TIMEOUT",
    ].map((what) => `ERR_${name}_${what}`),
  ),
])

export const isNetworkCode = (code: unknown): code is string => NETWORK.has(code as string)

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
  const kind = NETWORK.has(nativeCode)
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
