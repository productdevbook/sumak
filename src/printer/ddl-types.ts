import { UnsupportedDialectFeatureError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"

export interface MappedType {
  readonly type: string
  readonly trailing: readonly string[]
  readonly unkeyable: boolean
}

const PLAIN = (type: string): MappedType => ({ type, trailing: [], unkeyable: false })
const UNKEYABLE = (type: string): MappedType => ({ type, trailing: [], unkeyable: true })

const PG_ONLY_TYPE =
  /^(?:vector\(\d+\)|tsvector|inet|cidr|macaddr|citext|geometry|(?:int[48]|num|ts|tstz|date)range)$/

const SIZED = /^(varchar|char)\((\d+)\)$/

function refuse(dialect: SQLDialect, type: string, hint: string): never {
  throw new UnsupportedDialectFeatureError(dialect, `column type "${type}" (${hint})`)
}

function sqliteType(type: string): MappedType {
  switch (type) {
    case "serial":
    case "bigserial":
      return PLAIN("integer")
    case "json":
    case "jsonb":
    case "uuid":
      return PLAIN("text")
    case "bytea":
      return PLAIN("blob")
    case "interval":
      return refuse(
        "sqlite",
        type,
        "SQLite has no interval type; store the value as text or seconds",
      )
  }
  return PLAIN(type)
}

function mysqlType(type: string): MappedType {
  switch (type) {
    case "text":
      return UNKEYABLE(type)
    case "serial":
      return { type: "int", trailing: ["AUTO_INCREMENT"], unkeyable: false }
    case "bigserial":
      return { type: "bigint", trailing: ["AUTO_INCREMENT"], unkeyable: false }
    case "jsonb":
      return PLAIN("json")
    case "uuid":
      return PLAIN("char(36)")
    case "bytea":
      return PLAIN("longblob")
    case "timestamptz":
      return PLAIN("timestamp")
    case "interval":
      return refuse("mysql", type, "MySQL has no interval type; store the value as text or seconds")
    case "varchar":
      return refuse(
        "mysql",
        type,
        "MySQL needs a length: use varchar(n), or text for an unkeyed column",
      )
  }
  return PLAIN(type)
}

function mssqlType(type: string): MappedType {
  const sized = SIZED.exec(type)
  if (sized) {
    const n = Number(sized[2])
    const national = sized[1] === "varchar" ? "nvarchar" : "nchar"
    if (n > 4000)
      return national === "nvarchar"
        ? UNKEYABLE("nvarchar(max)")
        : refuse("mssql", type, "nchar holds at most 4000 characters")
    return PLAIN(`${national}(${n})`)
  }
  switch (type) {
    case "serial":
      return { type: "int", trailing: ["IDENTITY(1,1)"], unkeyable: false }
    case "bigserial":
      return { type: "bigint", trailing: ["IDENTITY(1,1)"], unkeyable: false }
    case "boolean":
      return PLAIN("bit")
    case "text":
    case "varchar":
    case "json":
    case "jsonb":
      return UNKEYABLE("nvarchar(max)")
    case "char":
      return PLAIN("nchar(1)")
    case "timestamp":
      return PLAIN("datetime2")
    case "timestamptz":
      return PLAIN("datetimeoffset")
    case "uuid":
      return PLAIN("uniqueidentifier")
    case "bytea":
      return UNKEYABLE("varbinary(max)")
    case "double precision":
      return PLAIN("float")
    case "interval":
      return refuse(
        "mssql",
        type,
        "SQL Server has no interval type; store the value as text or seconds",
      )
  }
  return PLAIN(type)
}

/**
 * Maps the type names the column factories produce to the dialect's own. A string that is not
 * one of those names is returned as written. PostgreSQL keeps every name. A column with
 * `dialectTypes` prints the type of its dialect and is refused on a dialect it names no type for.
 *
 * @internal
 */
export function mapColumnType(
  dialect: SQLDialect,
  dataType: string,
  dialectTypes?: Partial<Record<SQLDialect, string>>,
): MappedType {
  if (dialectTypes !== undefined) {
    const own = dialectTypes[dialect]
    if (own === undefined)
      throw new UnsupportedDialectFeatureError(dialect, `customType ${dataType}`)
    return PLAIN(own)
  }
  const type = dataType.trim()
  if (dialect !== "pg" && (type.endsWith("[]") || PG_ONLY_TYPE.test(type))) {
    refuse(dialect, type, "only PostgreSQL has this type")
  }
  switch (dialect) {
    case "sqlite":
      return sqliteType(type)
    case "mysql":
      return mysqlType(type)
    case "mssql":
      return mssqlType(type)
    default:
      return PLAIN(dataType)
  }
}
