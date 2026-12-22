/** What a `-- @param` or `-- @column` line may name besides a `table.column`. */
export const SQL_TYPE_NAMES = [
  "boolean",
  "number",
  "bigint",
  "numeric",
  "string",
  "date",
  "timestamp",
  "bytes",
  "json",
  "uuid",
] as const

export type SqlTypeName = (typeof SQL_TYPE_NAMES)[number]

/**
 * How a value with no column of the schema behind it is written and read. `"bigint:number"` and
 * `"numeric:number"` read a 64-bit integer and a numeric as a `number`.
 *
 * ```ts
 * import type { SqlFileCodec } from "sumak/sql"
 *
 * const codec: SqlFileCodec = "bigint:number"
 * ```
 */
export type SqlFileCodec = SqlTypeName | "bigint:number" | "numeric:number"

/**
 * The type of a parameter or a result column of a compiled SQL file: a column of the schema, by its
 * keys, or a codec.
 *
 * ```ts
 * import type { SqlFileType } from "sumak/sql"
 *
 * const types: SqlFileType[] = [
 *   { table: "users", column: "name" },
 *   { codec: "string", array: true },
 * ]
 * ```
 */
export type SqlFileType =
  | { readonly table: string; readonly column: string }
  | { readonly codec: SqlFileCodec; readonly array?: boolean }

/**
 * A parameter of a compiled SQL file.
 *
 * ```ts
 * import type { SqlFileParam } from "sumak/sql"
 *
 * const since: SqlFileParam = { name: "since", type: { codec: "number" }, nullable: false }
 * ```
 */
export interface SqlFileParam {
  readonly name: string
  readonly type: SqlFileType
  /** Declared `null` in the file; any other parameter refuses null. */
  readonly nullable: boolean
}

/**
 * A result column of a compiled SQL file.
 *
 * ```ts
 * import type { SqlFileColumn } from "sumak/sql"
 *
 * const spent: SqlFileColumn = { name: "spent", type: { codec: "numeric" } }
 * ```
 */
export interface SqlFileColumn {
  readonly name: string
  readonly type: SqlFileType
  /** Written `AS "name!"`: a null throws `ResultDecodeError`. */
  readonly required?: boolean
}

/**
 * A SQL file after the database has described it: all that running it needs. It is plain data, so a
 * build can write it into a module that calls `sqlFile()`.
 *
 * ```ts
 * import type { SqlFileSource } from "sumak/sql"
 *
 * const source: SqlFileSource = {
 *   file: "src/user-names.sql",
 *   dialect: "pg",
 *   sql: "SELECT name FROM users WHERE id = $1",
 *   bind: [0],
 *   params: [{ name: "id", type: { table: "users", column: "id" }, nullable: false }],
 *   columns: [{ name: "name", type: { table: "users", column: "name" } }],
 *   tables: ["users"],
 *   opaque: false,
 * }
 * ```
 */
export interface SqlFileSource {
  /** The path from the project root; names the statement in query events. */
  readonly file: string
  readonly dialect: "pg" | "mysql" | "sqlite" | "mssql"
  /** The statement with the placeholders of the dialect. */
  readonly sql: string
  /** The position in `params` of the value each placeholder binds. */
  readonly bind: readonly number[]
  readonly params: readonly SqlFileParam[]
  readonly columns: readonly SqlFileColumn[]
  /** The schema keys of every table and view the statement reads or writes, through views too. */
  readonly tables: readonly string[]
  /** The database cannot tell everything the statement reads. */
  readonly opaque: boolean
  /** The reason written after `-- @unscoped`. */
  readonly unscoped?: string
}
