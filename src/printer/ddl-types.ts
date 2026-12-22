import type { ExpressionNode } from "../ast/nodes.ts"
import { unsupportedForm, enginesOf } from "../dialect/features.ts"
import type { Engine } from "../dialect/version.ts"
import type { SQLDialect } from "../types.ts"
import { quoteStringLiteral } from "../utils/security.ts"

/** What a column holds besides its type: the values it is limited to, and whether its table is a SQLite STRICT table. */
export interface ColumnShape {
  readonly oneOf?: readonly string[]
  readonly enumName?: string
  readonly strict?: boolean
}

export interface MappedType {
  readonly type: string
  readonly trailing: readonly string[]
  readonly unkeyable: boolean
}

const PLAIN = (type: string): MappedType => ({ type, trailing: [], unkeyable: false })
const UNKEYABLE = (type: string): MappedType => ({ type, trailing: [], unkeyable: true })

const PG_ONLY_TYPE =
  /^(?:vector\(\d+\)|tsvector|inet|cidr|macaddr|citext|(?:geometry|geography)(?:\([A-Za-z]+(?:,\d+)?\))?|(?:int[48]|num|ts|tstz|date)(?:multi)?range)$/

const STRICT_OWN = new Set(["INT", "INTEGER", "REAL", "TEXT", "BLOB", "ANY"])

function strictOwn(own: string): string {
  const upper = own.trim().toUpperCase()
  if (!STRICT_OWN.has(upper)) {
    throw unsupportedForm(
      "sqlite",
      `column type "${own}" in a STRICT table (it allows INT, INTEGER, REAL, TEXT, BLOB and ANY)`,
    )
  }
  return upper
}

/** The type a STRICT table prints for a portable type: the five names SQLite allows. */
function strictType(type: string): string {
  const base = type
    .toLowerCase()
    .replace(/\(.*\)$/, "")
    .trim()
  switch (base) {
    case "boolean":
    case "smallint":
    case "integer":
    case "int":
    case "bigint":
    case "serial":
    case "bigserial":
      return "INTEGER"
    case "real":
    case "double precision":
    case "float":
      return "REAL"
    case "bytea":
      return "BLOB"
    case "interval":
      return refuse(
        "sqlite",
        type,
        "SQLite has no interval type; store the value as text or seconds",
      )
  }
  return "TEXT"
}

/** `column IN ('a', 'b')`: the CHECK that holds a column to a list of values. */
export function oneOfExpression(column: string, values: readonly string[]): ExpressionNode {
  return {
    type: "in",
    expr: { type: "column_ref", column },
    values: values.map((value): ExpressionNode => ({ type: "literal", value })),
    negated: false,
  }
}

/** Whether a column type is one a STRICT SQLite table can print. */
export function isStrictType(type: string): boolean {
  return STRICT_OWN.has(type.trim().toUpperCase())
}

const SIZED = /^(varchar|char)\((\d+)\)$/

function refuse(
  dialect: SQLDialect,
  type: string,
  hint: string,
  runsOn: readonly Engine[] = ["pg"],
): never {
  throw unsupportedForm(dialect, `column type "${type}" (${hint})`, runsOn)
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
    case "timestamp":
    case "timestamptz":
      return PLAIN("datetime(6)")
    case "interval":
      return refuse("mysql", type, "MySQL has no interval type; store the value as text or seconds")
    case "varchar":
      return refuse(
        "mysql",
        type,
        "MySQL needs a length: use varchar(n), or text for an unkeyed column",
        ["pg", "sqlite", "mssql"],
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
  shape?: ColumnShape,
): MappedType {
  if (shape?.enumName !== undefined && dialect !== "pg") {
    const { enumName: _enum, ...rest } = shape
    return mapColumnType(dialect, "text", undefined, rest)
  }
  if (shape?.oneOf !== undefined && dialect === "mysql" && shape.enumName === undefined) {
    return PLAIN(`enum(${shape.oneOf.map((v) => quoteStringLiteral(v, "mysql")).join(",")})`)
  }
  if (dialectTypes !== undefined) {
    const own = dialectTypes[dialect]
    if (own === undefined)
      throw unsupportedForm(dialect, `customType ${dataType}`, enginesOf(Object.keys(dialectTypes)))
    if (dialect === "sqlite" && shape?.strict) return PLAIN(strictOwn(own))
    return /^nvarchar\(max\)$/i.test(own) ? UNKEYABLE(own) : PLAIN(own)
  }
  const type = dataType.trim()
  if (dialect === "sqlite" && shape?.strict) return PLAIN(strictType(type))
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
