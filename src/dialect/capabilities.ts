import type { Engine, DialectVersion } from "./version.ts"
import { versionAtLeast } from "./version.ts"

export interface Capabilities {
  /** Bound values in one statement. */
  readonly maxParameters: number
  /** The longest name of a table, column or index; `null` when the database states none. */
  readonly maxIdentifierLength: number | null
  readonly identifierLengthUnit: "bytes" | "characters" | null
  /** The longest alias, where it differs from an object name. */
  readonly maxAliasLength: number | null
  /** Rows in one `INSERT … VALUES`; `null` when the database states none. */
  readonly maxRowsPerValues: number | null
  readonly nativeBoolean: boolean
  readonly returning: {
    readonly insert: boolean
    readonly update: boolean
    readonly delete: boolean
  }
  readonly upsert: "on-conflict" | "on-duplicate" | "merge"
  /** True when a failed transaction also undoes the DDL it ran. */
  readonly transactionalDdl: boolean
}

function freeze(c: Capabilities): Capabilities {
  Object.freeze(c.returning)
  return Object.freeze(c)
}

const ALL = { insert: true, update: true, delete: true } as const
const NONE = { insert: false, update: false, delete: false } as const

const pg = freeze({
  maxParameters: 65535,
  maxIdentifierLength: 63,
  identifierLengthUnit: "bytes",
  maxAliasLength: 63,
  maxRowsPerValues: null,
  nativeBoolean: true,
  returning: { ...ALL },
  upsert: "on-conflict",
  transactionalDdl: true,
})
const mysql = freeze({
  maxParameters: 65535,
  maxIdentifierLength: 64,
  identifierLengthUnit: "characters",
  maxAliasLength: 255,
  maxRowsPerValues: null,
  nativeBoolean: false,
  returning: { ...NONE },
  upsert: "on-duplicate",
  transactionalDdl: false,
})
const mariadb = (update: boolean): Capabilities =>
  freeze({ ...mysql, returning: { insert: true, update, delete: true } })
const mariadbBefore13 = mariadb(false)
const mariadb13 = mariadb(true)
const sqlite = freeze({
  maxParameters: 32766,
  maxIdentifierLength: null,
  identifierLengthUnit: null,
  maxAliasLength: null,
  maxRowsPerValues: null,
  nativeBoolean: false,
  returning: { ...ALL },
  upsert: "on-conflict",
  transactionalDdl: true,
})
const mssql = freeze({
  // The server takes 2100, and sp_executesql, which the driver calls, uses two of them.
  maxParameters: 2098,
  maxIdentifierLength: 128,
  identifierLengthUnit: "characters",
  maxAliasLength: 128,
  maxRowsPerValues: 1000,
  nativeBoolean: false,
  returning: { ...ALL },
  upsert: "merge",
  transactionalDdl: true,
})

export function capabilitiesFor(engine: Engine, version: DialectVersion): Capabilities {
  switch (engine) {
    case "pg":
      return pg
    case "mysql":
      return mysql
    case "mariadb":
      return versionAtLeast(version, "13.0") ? mariadb13 : mariadbBefore13
    case "sqlite":
      return sqlite
    case "mssql":
      return mssql
  }
}
