import { SumakError } from "../errors.ts"
import type { DbErrorKind } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import type { Driver, DriverErrorInfo } from "./types.ts"

/** What an error of a database client says, the same shape for every client. */
export interface NativeError {
  readonly kind: DbErrorKind
  readonly nativeCode: string | number | undefined
  readonly constraint: string | undefined
  readonly table: string | undefined
  readonly columns: readonly string[] | undefined
}

type Fields = Readonly<Record<string, unknown>>
type Code = string | number | undefined

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined
const positive = (value: unknown): number | undefined =>
  typeof value === "number" && value > 0 ? value : undefined

const SQLSTATE = /^[0-9A-Z]{5}$/

const SQLITE_NUMBERS: Readonly<Record<number, string>> = {
  5: "SQLITE_BUSY",
  6: "SQLITE_LOCKED",
  9: "SQLITE_INTERRUPT",
  14: "SQLITE_CANTOPEN",
  19: "SQLITE_CONSTRAINT",
  26: "SQLITE_NOTADB",
  275: "SQLITE_CONSTRAINT_CHECK",
  517: "SQLITE_BUSY_SNAPSHOT",
  787: "SQLITE_CONSTRAINT_FOREIGNKEY",
  1299: "SQLITE_CONSTRAINT_NOTNULL",
  1555: "SQLITE_CONSTRAINT_PRIMARYKEY",
  1811: "SQLITE_CONSTRAINT_TRIGGER",
  2067: "SQLITE_CONSTRAINT_UNIQUE",
  2579: "SQLITE_CONSTRAINT_ROWID",
}

function codeOf(dialect: SQLDialect, e: Fields, message: string): Code {
  switch (dialect) {
    case "pg": {
      // Bun.SQL keeps the SQLSTATE in `errno` and a code of its own in `code`.
      const errno = text(e.errno)
      return errno !== undefined && SQLSTATE.test(errno) ? errno : text(e.code)
    }
    case "mysql":
      // mysql2 names some MariaDB errors wrongly, so the number comes first.
      return positive(e.errno) ?? text(e.code)
    case "mssql":
      return positive(e.number) ?? text(e.code)
    case "sqlite": {
      const number = positive(e.errcode)
      if (number !== undefined) return SQLITE_NUMBERS[number] ?? number
      const code = text(e.extendedCode) ?? text(e.code)
      if (code?.startsWith("SQLITE_")) return code
      return (
        /\(extended: (SQLITE_\w+)\)/.exec(message)?.[1] ??
        /\bSQLITE_[A-Z_]+\b/.exec(message)?.[0] ??
        code
      )
    }
  }
}

const NETWORK: ReadonlySet<Code> = new Set([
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

export const isNetworkCode = (code: unknown): code is string => NETWORK.has(code as Code)

const PG: Readonly<Record<string, DbErrorKind>> = {
  "23505": "unique",
  "23503": "foreignKey",
  "23502": "notNull",
  "23514": "check",
  "23P01": "check",
  "40001": "serialization",
  "40P01": "deadlock",
  "55P03": "timeout",
  "57P01": "connection",
  "57P02": "connection",
  "57P03": "connection",
  "57P05": "connection",
}

const MYSQL: Readonly<Record<string, DbErrorKind>> = {
  1062: "unique",
  1586: "unique",
  1451: "foreignKey",
  1452: "foreignKey",
  1216: "foreignKey",
  1217: "foreignKey",
  1048: "notNull",
  1364: "notNull",
  3819: "check",
  4025: "check",
  1213: "deadlock",
  1205: "timeout",
  3024: "timeout",
  1969: "timeout",
  1317: "cancelled",
  2002: "connection",
  2003: "connection",
  2006: "connection",
  2013: "connection",
  1040: "connection",
  1053: "connection",
  PROTOCOL_CONNECTION_LOST: "connection",
}

const MSSQL: Readonly<Record<string, DbErrorKind>> = {
  2627: "unique",
  2601: "unique",
  515: "notNull",
  3960: "serialization",
  1205: "deadlock",
  1222: "timeout",
  ETIMEOUT: "timeout",
  ECANCEL: "cancelled",
  ESOCKET: "connection",
  ECONNCLOSED: "connection",
  ELOGIN: "connection",
}

const SQLITE: Readonly<Record<string, DbErrorKind>> = {
  SQLITE_CONSTRAINT_UNIQUE: "unique",
  SQLITE_CONSTRAINT_PRIMARYKEY: "unique",
  SQLITE_CONSTRAINT_ROWID: "unique",
  SQLITE_CONSTRAINT_FOREIGNKEY: "foreignKey",
  SQLITE_CONSTRAINT_NOTNULL: "notNull",
  SQLITE_CONSTRAINT_CHECK: "check",
  SQLITE_CONSTRAINT_TRIGGER: "check",
  SQLITE_BUSY_SNAPSHOT: "serialization",
  SQLITE_INTERRUPT: "cancelled",
  SQLITE_NOTADB: "connection",
}

const lookup = (map: Readonly<Record<string, DbErrorKind>>, code: Code): DbErrorKind | undefined =>
  code !== undefined && Object.hasOwn(map, code) ? map[code] : undefined

function sqliteKind(code: Code, message: string): DbErrorKind | undefined {
  const known = lookup(SQLITE, code)
  if (known !== undefined || typeof code !== "string") return known
  if (/^SQLITE_(?:BUSY|LOCKED)/.test(code)) return "timeout"
  if (code.startsWith("SQLITE_CANTOPEN")) return "connection"
  if (code !== "SQLITE_CONSTRAINT") return undefined
  if (/UNIQUE constraint failed/.test(message)) return "unique"
  if (/NOT NULL constraint failed/.test(message)) return "notNull"
  if (/CHECK constraint failed/.test(message)) return "check"
  if (/FOREIGN KEY constraint failed/.test(message)) return "foreignKey"
  return undefined
}

function kindOf(dialect: SQLDialect, code: Code, message: string): DbErrorKind {
  if (NETWORK.has(code)) return "connection"
  switch (dialect) {
    case "pg":
      if (code === "57014") return /timeout/i.test(message) ? "timeout" : "cancelled"
      if (typeof code === "string" && SQLSTATE.test(code) && code.startsWith("08")) {
        return "connection"
      }
      // node-postgres gives a lost connection no code.
      if (code === undefined && message.startsWith("Connection terminated")) return "connection"
      return lookup(PG, code) ?? "unknown"
    case "mysql":
      return lookup(MYSQL, code) ?? "unknown"
    case "mssql":
      if (code === 547) {
        // A DELETE or UPDATE of a referenced row is told as a REFERENCE constraint.
        if (/\b(?:FOREIGN KEY|REFERENCE)\b/.test(message)) return "foreignKey"
        return /\bCHECK\b/.test(message) ? "check" : "unknown"
      }
      return lookup(MSSQL, code) ?? "unknown"
    case "sqlite":
      return sqliteKind(code, message) ?? "unknown"
  }
}

interface Names {
  constraint?: string | undefined
  table?: string | undefined
  columns?: readonly string[] | undefined
}

const lastPart = (name: string | undefined): string | undefined => name?.split(".").at(-1)

/** The names in `Key (a, "b C")=(…)`; the values after them are never read. */
function pgKeyColumns(detail: string | undefined): readonly string[] | undefined {
  const list = detail === undefined ? undefined : /^Key \((.*?)\)=\(/.exec(detail)?.[1]
  if (list === undefined) return undefined
  const names = list.split(", ")
  if (!names.every((name) => /^(?:"(?:[^"]|"")+"|[^"()\s]+)$/.test(name))) return undefined
  return names.map((name) =>
    name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name,
  )
}

function pgNames(e: Fields): Names {
  const column = text(e.column) ?? text(e.column_name)
  return {
    constraint: text(e.constraint) ?? text(e.constraint_name),
    table: text(e.table) ?? text(e.table_name),
    columns: column === undefined ? pgKeyColumns(text(e.detail)) : [column],
  }
}

function mysqlNames(kind: DbErrorKind, message: string): Names {
  switch (kind) {
    case "unique": {
      const marker = " for key '"
      const at = message.lastIndexOf(marker)
      if (at < 0) return {}
      const key = message.slice(at + marker.length).replace(/'[^']*$/, "")
      const dot = key.indexOf(".")
      return dot < 0
        ? { constraint: key }
        : { table: key.slice(0, dot), constraint: key.slice(dot + 1) }
    }
    case "foreignKey": {
      const columns = /FOREIGN KEY \(([^)]*)\)/.exec(message)?.[1]
      return {
        table: /fails \(`[^`]*`\.`([^`]*)`/.exec(message)?.[1],
        constraint: /CONSTRAINT `([^`]*)`/.exec(message)?.[1],
        columns:
          columns === undefined ? undefined : [...columns.matchAll(/`([^`]*)`/g)].map((m) => m[1]!),
      }
    }
    case "notNull": {
      const column = /^(?:Column|Field) '([^']*)'/.exec(message)?.[1]
      return column === undefined ? {} : { columns: [column] }
    }
    case "check":
      return {
        constraint: /[Cc]onstraint '([^']*)'|CONSTRAINT `([^`]*)`/
          .exec(message)
          ?.slice(1)
          .find((name) => name !== undefined),
        table: /failed for `[^`]*`\.`([^`]*)`/.exec(message)?.[1],
      }
    default:
      return {}
  }
}

function mssqlNames(kind: DbErrorKind, message: string): Names {
  const constraint = /(?:constraint|index) ['"]([^'"]*)['"]/.exec(message)?.[1]
  const column = /column '([^']*)'/.exec(message)?.[1]
  switch (kind) {
    case "unique":
      return { constraint, table: lastPart(/object '([^']*)'/.exec(message)?.[1]) }
    case "notNull":
      return {
        table: lastPart(/table '([^']*)'/.exec(message)?.[1]),
        columns: column === undefined ? undefined : [column],
      }
    case "foreignKey":
    case "check":
      // For a refused INSERT or UPDATE the text names the referenced table, not the one written.
      if (/\bFOREIGN KEY\b/.test(message)) return { constraint }
      return {
        constraint,
        table: lastPart(/table "([^"]*)"/.exec(message)?.[1]),
        columns: column === undefined ? undefined : [column],
      }
    default:
      return {}
  }
}

function sqliteNames(kind: DbErrorKind, message: string): Names {
  if (kind === "check") {
    const name = /CHECK constraint failed: ([^\s:]+)(?::|$)/.exec(message)?.[1]
    // An unnamed CHECK is told by its expression.
    return name === undefined || /[()<>=]/.test(name) ? {} : { constraint: name }
  }
  if (kind !== "unique" && kind !== "notNull") return {}
  const list = /(?:UNIQUE|NOT NULL) constraint failed: (.*?)(?:: SQLITE_|$)/.exec(message)?.[1]
  if (list === undefined) return {}
  const index = /^index '(.*)'$/.exec(list)?.[1]
  if (index !== undefined) return { constraint: index }
  const pairs = list.split(", ").map((name) => name.split("."))
  if (pairs.some((pair) => pair.length !== 2)) return {}
  return { table: pairs[0]![0], columns: pairs.map((pair) => pair[1]!) }
}

function namesOf(dialect: SQLDialect, kind: DbErrorKind, e: Fields, message: string): Names {
  switch (dialect) {
    case "pg":
      return pgNames(e)
    case "mysql": {
      const names = mysqlNames(kind, message)
      return {
        constraint: names.constraint ?? text(e.constraint),
        table: names.table ?? text(e.table),
        columns: names.columns,
      }
    }
    case "mssql":
      return mssqlNames(kind, message)
    case "sqlite":
      return sqliteNames(kind, message)
  }
}

export function readNativeError(driver: Driver, error: unknown): NativeError {
  const { dialect } = driver.capabilities
  const fields: Fields = typeof error === "object" && error !== null ? (error as Fields) : {}
  const message = text(fields.message) ?? ""
  let given: DriverErrorInfo = {}
  try {
    given = driver.errorInfo?.(error) ?? given
  } catch {
    // Reading an error must not replace it.
  }
  const nativeCode = given.nativeCode ?? codeOf(dialect, fields, message)
  const kind = kindOf(dialect, nativeCode, message)
  const names = namesOf(dialect, kind, fields, message)
  return {
    kind,
    nativeCode,
    constraint: given.constraint ?? names.constraint,
    table: given.table ?? names.table,
    columns: given.column === undefined ? names.columns : [given.column],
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
