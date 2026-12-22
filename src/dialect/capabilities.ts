import type { DialectVersion } from "./version.ts"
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

const ALL = /* @__PURE__ */ Object.freeze({ insert: true, update: true, delete: true })
const NONE = /* @__PURE__ */ Object.freeze({ insert: false, update: false, delete: false })

// One constant per engine, so that a bundler keeps the one of the dialect it finds.
export const PG_CAPABILITIES: Capabilities = /* @__PURE__ */ Object.freeze({
  maxParameters: 65535,
  maxIdentifierLength: 63,
  identifierLengthUnit: "bytes",
  maxAliasLength: 63,
  maxRowsPerValues: null,
  nativeBoolean: true,
  returning: ALL,
  upsert: "on-conflict",
  transactionalDdl: true,
})

export const MYSQL_CAPABILITIES: Capabilities = /* @__PURE__ */ Object.freeze({
  maxParameters: 65535,
  maxIdentifierLength: 64,
  identifierLengthUnit: "characters",
  maxAliasLength: 255,
  maxRowsPerValues: null,
  nativeBoolean: false,
  returning: NONE,
  upsert: "on-duplicate",
  transactionalDdl: false,
})

export const mariadbCapabilities = (version: DialectVersion): Capabilities =>
  Object.freeze({
    ...MYSQL_CAPABILITIES,
    returning: Object.freeze({
      insert: true,
      update: versionAtLeast(version, "13.0"),
      delete: true,
    }),
  })

export const SQLITE_CAPABILITIES: Capabilities = /* @__PURE__ */ Object.freeze({
  maxParameters: 32766,
  maxIdentifierLength: null,
  identifierLengthUnit: null,
  maxAliasLength: null,
  maxRowsPerValues: null,
  nativeBoolean: false,
  returning: ALL,
  upsert: "on-conflict",
  transactionalDdl: true,
})

export const MSSQL_CAPABILITIES: Capabilities = /* @__PURE__ */ Object.freeze({
  // The server takes 2100, and sp_executesql, which the driver calls, uses two of them.
  maxParameters: 2098,
  maxIdentifierLength: 128,
  identifierLengthUnit: "characters",
  maxAliasLength: 128,
  maxRowsPerValues: 1000,
  nativeBoolean: false,
  returning: ALL,
  upsert: "merge",
  transactionalDdl: true,
})
