import type { SQLDialect } from "../types.ts"

interface ParsedType {
  readonly base: string
  readonly args: string
  readonly zone: boolean
  readonly array: boolean
}

function parseType(dataType: string): ParsedType | undefined {
  let t = dataType.trim().toLowerCase().replace(/\s+/g, " ")
  const array = t.endsWith("[]")
  if (array) t = t.slice(0, -2)
  const zone = /\bwith time zone\b/.test(t)
  t = t.replace(/\s*\bwith(?:out)? time zone\b/, "")
  const m = /^([a-z_][a-z0-9_ ]*?)\s*(?:\(\s*([^)]*?)\s*\))?$/.exec(t)
  if (!m) return undefined
  return { base: m[1]!, args: m[2] ?? "", zone, array }
}

export function isJsonType(dataType: string): boolean {
  const parsed = parseType(dataType)
  return (
    parsed !== undefined && !parsed.array && (parsed.base === "json" || parsed.base === "jsonb")
  )
}

const withArgs = (name: string, args: string): string => (args ? `${name}(${args})` : name)

function mysqlCastType(p: ParsedType): string | undefined {
  switch (p.base) {
    case "int":
    case "integer":
    case "smallint":
    case "bigint":
    case "tinyint":
    case "mediumint":
    case "serial":
    case "bigserial":
    case "bool":
    case "boolean":
      return "SIGNED"
    case "text":
    case "string":
      return "CHAR"
    case "varchar":
    case "character varying":
    case "char":
    case "character":
      return withArgs("CHAR", p.args)
    case "real":
    case "float4":
      return "FLOAT"
    case "double precision":
    case "double":
    case "float8":
    case "float":
      return "DOUBLE"
    case "numeric":
    case "decimal":
      return withArgs("DECIMAL", p.args)
    case "timestamp":
    case "timestamptz":
    case "datetime":
      return withArgs("DATETIME", p.args)
    case "time":
      return withArgs("TIME", p.args)
    case "json":
    case "jsonb":
      return "JSON"
    case "bytea":
    case "blob":
    case "binary":
    case "varbinary":
      return withArgs("BINARY", p.args)
    case "uuid":
      return "CHAR(36)"
  }
  return undefined
}

function mssqlCastType(p: ParsedType): string | undefined {
  switch (p.base) {
    case "bool":
    case "boolean":
      return "bit"
    case "serial":
      return "int"
    case "bigserial":
      return "bigint"
    case "text":
    case "string":
    case "json":
    case "jsonb":
      return "nvarchar(max)"
    case "varchar":
    case "character varying":
      return withArgs("varchar", p.args || "max")
    case "timestamp":
    case "datetime":
      return p.zone ? withArgs("datetimeoffset", p.args) : withArgs("datetime2", p.args)
    case "timestamptz":
      return withArgs("datetimeoffset", p.args)
    case "double precision":
    case "double":
    case "float8":
      return "float"
    case "float4":
      return "real"
    case "bytea":
      return "varbinary(max)"
    case "uuid":
      return "uniqueidentifier"
  }
  return undefined
}

/**
 * The type name a dialect's `CAST(… AS type)` accepts for a type written
 * the PostgreSQL way. MySQL has no `CAST AS integer / text / boolean /
 * timestamp`, and in T-SQL `timestamp` is `rowversion` and a bare
 * `varchar` is `varchar(30)`. Names with no mapping pass through.
 *
 * @internal
 */
export function castTypeFor(dialect: SQLDialect, dataType: string): string {
  if (dialect !== "mysql" && dialect !== "mssql") return dataType
  const parsed = parseType(dataType)
  if (!parsed || parsed.array) return dataType
  const mapped = dialect === "mysql" ? mysqlCastType(parsed) : mssqlCastType(parsed)
  return mapped ?? dataType
}
