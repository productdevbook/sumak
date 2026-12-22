import { ConflictingClausesError, InvalidArgumentError } from "../errors.ts"
import { quote, echo } from "../utils/quote.ts"

const TABLE_HINTS = [
  "NOLOCK",
  "READUNCOMMITTED",
  "READCOMMITTED",
  "READCOMMITTEDLOCK",
  "REPEATABLEREAD",
  "SERIALIZABLE",
  "HOLDLOCK",
  "UPDLOCK",
  "XLOCK",
  "ROWLOCK",
  "PAGLOCK",
  "TABLOCK",
  "TABLOCKX",
  "READPAST",
  "NOWAIT",
  "FORCESCAN",
  "FORCESEEK",
] as const

const QUERY_HINTS = [
  "RECOMPILE",
  "FORCE ORDER",
  "OPTIMIZE FOR UNKNOWN",
  "HASH JOIN",
  "LOOP JOIN",
  "MERGE JOIN",
] as const

/**
 * A SQL Server table hint: `WITH (NOLOCK)`.
 *
 * @experimental
 */
export type MssqlTableHint = (typeof TABLE_HINTS)[number]

/**
 * A SQL Server query hint: `OPTION (RECOMPILE, MAXDOP 1)`.
 *
 * @experimental
 */
export type MssqlQueryHint =
  | (typeof QUERY_HINTS)[number]
  | { readonly maxdop: number }
  | { readonly maxrecursion: number }

/** Index hints of MySQL and MariaDB. `useIndex` and `forceIndex` exclude each other. */
export interface MysqlHints {
  readonly useIndex?: readonly string[]
  readonly forceIndex?: readonly string[]
  readonly ignoreIndex?: readonly string[]
}

export interface MssqlHints {
  readonly table?: readonly MssqlTableHint[]
  readonly index?: readonly string[]
}

/** `INDEXED BY "name"`, or `NOT INDEXED`. */
export type SqliteHints =
  | { readonly indexedBy: string; readonly notIndexed?: never }
  | { readonly notIndexed: true; readonly indexedBy?: never }

/**
 * Hints for one table, per database. A dialect prints its own and ignores the others.
 *
 * @experimental
 */
export interface TableHints {
  readonly mysql?: MysqlHints
  readonly mssql?: MssqlHints
  readonly sqlite?: SqliteHints
}

/**
 * Hints for a whole statement. A dialect prints its own and ignores the others.
 *
 * @experimental
 */
export interface QueryOptions {
  readonly mssql?: readonly MssqlQueryHint[]
}

function record(value: unknown, where: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InvalidArgumentError(`${where} takes an object`)
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) {
      throw new InvalidArgumentError(
        `${where} has no ${quote(key)}; it takes ${keys.map((k) => `"${k}"`).join(", ")}`,
      )
    }
  }
  return value as Record<string, unknown>
}

function names(value: unknown, where: string): readonly string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new InvalidArgumentError(`${where} takes a list with at least one index name`)
  }
  return Object.freeze(value.map((name) => indexName(name, where)))
}

function indexName(value: unknown, where: string): string {
  if (typeof value !== "string" || value === "") {
    throw new InvalidArgumentError(`${where} takes an index name, got ${echo(value)}`)
  }
  return value
}

function allowed<T extends string>(value: unknown, list: readonly T[], where: string): T {
  if (typeof value === "string" && (list as readonly string[]).includes(value)) return value as T
  throw new InvalidArgumentError(
    `${where} does not take ${echo(value)}; it takes one of: ${list.join(", ")}`,
  )
}

function mysqlHints(value: unknown): MysqlHints {
  const given = record(value, "hints.mysql", ["useIndex", "forceIndex", "ignoreIndex"])
  if (given.useIndex !== undefined && given.forceIndex !== undefined) {
    throw new ConflictingClausesError("hints.mysql takes useIndex or forceIndex, not both")
  }
  return Object.freeze({
    ...(given.useIndex === undefined
      ? {}
      : { useIndex: names(given.useIndex, "hints.mysql.useIndex") }),
    ...(given.forceIndex === undefined
      ? {}
      : { forceIndex: names(given.forceIndex, "hints.mysql.forceIndex") }),
    ...(given.ignoreIndex === undefined
      ? {}
      : { ignoreIndex: names(given.ignoreIndex, "hints.mysql.ignoreIndex") }),
  })
}

function mssqlHints(value: unknown): MssqlHints {
  const given = record(value, "hints.mssql", ["table", "index"])
  if (given.table !== undefined && (!Array.isArray(given.table) || given.table.length === 0)) {
    throw new InvalidArgumentError("hints.mssql.table takes a list with at least one table hint")
  }
  const table = given.table as readonly unknown[] | undefined
  return Object.freeze({
    ...(table === undefined
      ? {}
      : {
          table: Object.freeze(table.map((h) => allowed(h, TABLE_HINTS, "hints.mssql.table"))),
        }),
    ...(given.index === undefined ? {} : { index: names(given.index, "hints.mssql.index") }),
  })
}

function sqliteHints(value: unknown): SqliteHints {
  const given = record(value, "hints.sqlite", ["indexedBy", "notIndexed"])
  if (given.indexedBy !== undefined && given.notIndexed !== undefined) {
    throw new ConflictingClausesError("hints.sqlite takes indexedBy or notIndexed, not both")
  }
  if (given.indexedBy !== undefined) {
    return Object.freeze({ indexedBy: indexName(given.indexedBy, "hints.sqlite.indexedBy") })
  }
  if (given.notIndexed !== true) {
    throw new InvalidArgumentError(
      'hints.sqlite takes { indexedBy: "name" } or { notIndexed: true }',
    )
  }
  return Object.freeze({ notIndexed: true })
}

/** A checked, frozen copy of the hints. @internal */
export function checkTableHints(value: unknown): TableHints {
  const given = record(value, "hints", ["mysql", "mssql", "sqlite"])
  return Object.freeze({
    ...(given.mysql === undefined ? {} : { mysql: mysqlHints(given.mysql) }),
    ...(given.mssql === undefined ? {} : { mssql: mssqlHints(given.mssql) }),
    ...(given.sqlite === undefined ? {} : { sqlite: sqliteHints(given.sqlite) }),
  })
}

function queryHint(value: unknown): MssqlQueryHint {
  if (typeof value !== "object" || value === null)
    return allowed(value, QUERY_HINTS, "option.mssql")
  const given = record(value, "option.mssql", ["maxdop", "maxrecursion"])
  const keys = Object.keys(given)
  const n = given[keys[0]!]
  if (keys.length !== 1 || typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 32_767) {
    throw new InvalidArgumentError(
      "option.mssql takes { maxdop: n } or { maxrecursion: n } with a whole number from 0 to 32767",
    )
  }
  return Object.freeze(value) as MssqlQueryHint
}

/** A checked, frozen copy of the statement options. @internal */
export function checkQueryOptions(value: unknown): QueryOptions {
  const given = record(value, "option()", ["mssql"])
  if (given.mssql === undefined) return Object.freeze({})
  if (!Array.isArray(given.mssql) || given.mssql.length === 0) {
    throw new InvalidArgumentError("option.mssql takes a list with at least one hint")
  }
  const list = given.mssql.map((hint) =>
    queryHint(typeof hint === "object" && hint !== null ? { ...hint } : hint),
  )
  return Object.freeze({ mssql: Object.freeze(list) })
}

/** `TABLESAMPLE`: how a sample of a table's rows is taken. */
export interface TableSample {
  readonly method: "bernoulli" | "system"
  /** 0 to 100. */
  readonly percent: number
  readonly seed?: number
}

/** A checked, frozen copy of the sample. @internal */
export function checkTableSample(value: unknown): TableSample {
  const given = record(value, "tableSample()", ["method", "percent", "seed"])
  const method = allowed(given.method, ["bernoulli", "system"] as const, "tableSample() method")
  const { percent, seed } = given
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100) {
    throw new InvalidArgumentError(
      `tableSample() percent is a number from 0 to 100, got ${echo(percent)}`,
    )
  }
  if (seed !== undefined && !Number.isSafeInteger(seed)) {
    throw new InvalidArgumentError(`tableSample() seed is a whole number, got ${echo(seed)}`)
  }
  return Object.freeze({
    method,
    percent,
    ...(seed === undefined ? {} : { seed: seed as number }),
  })
}
