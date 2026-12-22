import type { JsonShape } from "../ast/nodes.ts"
import {
  booleanResultCodec,
  countCodec,
  exactTotalCodec,
  jsonCodec,
  jsonResultCodec,
  measureCodec,
  numberCodec,
  roundedCodec,
  timestampCodec,
  totalCodec,
} from "../schema/codec.ts"
import type { Codec } from "../schema/codec.ts"
import type { ColumnDef } from "../schema/column.ts"
import type { SQLDialect } from "../types.ts"

const FAMILIES: Readonly<Record<string, JsonShape>> = {
  smallint: "plain",
  int2: "plain",
  integer: "plain",
  int: "plain",
  int4: "plain",
  serial: "plain",
  smallserial: "plain",
  tinyint: "plain",
  mediumint: "plain",
  year: "plain",
  boolean: "plain",
  bool: "plain",
  text: "plain",
  tinytext: "plain",
  mediumtext: "plain",
  longtext: "plain",
  ntext: "plain",
  varchar: "plain",
  "character varying": "plain",
  char: "plain",
  character: "plain",
  bpchar: "plain",
  nvarchar: "plain",
  nchar: "plain",
  uuid: "plain",
  uniqueidentifier: "plain",
  date: "plain",
  time: "time",
  timestamp: "plain",
  timestamptz: "plain",
  datetime: "plain",
  datetime2: "plain",
  smalldatetime: "plain",
  datetimeoffset: "plain",
  bigint: "int64",
  int8: "int64",
  bigserial: "int64",
  numeric: "numeric",
  decimal: "numeric",
  dec: "numeric",
  real: "float",
  float4: "float",
  float: "float",
  float8: "float",
  double: "float",
  "double precision": "float",
  bytea: "binary",
  blob: "binary",
  tinyblob: "binary",
  mediumblob: "binary",
  longblob: "binary",
  binary: "binary",
  varbinary: "binary",
  image: "binary",
  json: "json",
  jsonb: "json",
}

function familyOf(type: string, dialect: SQLDialect): JsonShape {
  if (dialect === "mssql" && (type === "money" || type === "smallmoney")) return "money"
  if (dialect === "mssql" && type === "bit") return "plain"
  // `inet::text` adds a "/32" the driver does not show; JSON prints the value as the driver does.
  if (dialect === "pg" && type === "inet") return "plain"
  return Object.hasOwn(FAMILIES, type) ? FAMILIES[type]! : "text"
}

function baseOf(type: string): string {
  return type
    .toLowerCase()
    .replace(/\([^)]*\)/g, "")
    .replace(/ (?:unsigned|zerofill|with(?:out)? time zone)\b/g, "")
    .trim()
}

/**
 * How a column travels inside JSON on a dialect, or `undefined` for a type JSON cannot carry: an
 * array of binary values.
 */
export function columnShape(
  def: Pick<ColumnDef, "dataType" | "dialectTypes" | "codec">,
  dialect: SQLDialect,
): JsonShape | undefined {
  const type = def.dialectTypes?.[dialect] ?? def.dataType
  if (type.trim().endsWith("[]")) {
    const element = familyOf(baseOf(type.replaceAll("[]", "")), dialect)
    if (element === "binary") return undefined
    return element === "int64" || element === "numeric" || element === "text"
      ? "textArray"
      : "plain"
  }
  const shape = familyOf(baseOf(type), dialect)
  // SQLite and SQL Server hand a codec of the caller the JSON text, not the value in it.
  if (
    shape === "json" &&
    def.codec !== jsonCodec &&
    (dialect === "sqlite" || dialect === "mssql")
  ) {
    return "text"
  }
  return shape
}

const PLAIN: ReadonlySet<Codec | undefined> = new Set([
  undefined,
  countCodec,
  numberCodec,
  roundedCodec,
  booleanResultCodec,
  timestampCodec,
])

/** The shape of an output that is not a column, from the codec its expression carries. */
export function computedShape(codec: Codec | undefined): JsonShape {
  if (codec === jsonResultCodec) return "json"
  if (codec === measureCodec || codec === totalCodec) return "float"
  if (codec === exactTotalCodec) return "int64"
  if (codec?.name.endsWith("[]")) {
    return /^(?:bigint|numeric)/.test(codec.name) ? "textArray" : "plain"
  }
  return PLAIN.has(codec) ? "plain" : "text"
}

function bytesOf(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

/**
 * Turns the JSON value of a shape back into what the driver returns for the same column in a flat
 * select; `undefined` when they are the same already.
 */
export function rebuilder(
  shape: JsonShape,
  codec: Codec | undefined,
  dialect: SQLDialect,
): ((value: unknown) => unknown) | undefined {
  switch (shape) {
    case "float":
      // SQLite prints an infinite value as Inf.
      return (value) =>
        typeof value === "string" ? Number(value.replace(/^([+-]?)Inf$/, "$1Infinity")) : value
    case "binary":
      return (value) => (typeof value === "string" ? bytesOf(value) : value)
    case "int64":
      if (codec !== undefined || dialect === "pg" || dialect === "mssql") return undefined
      return (value) => {
        const n = Number(value)
        return Number.isSafeInteger(n) ? n : value
      }
    case "numeric":
    case "money":
      return codec === undefined && dialect === "mssql" ? Number : undefined
    case "time":
      if (dialect !== "mssql") return undefined
      return (value) => {
        const [whole, fraction = ""] = String(value).split(".")
        return `${whole}.${fraction.slice(0, 3).padEnd(3, "0")}`
      }
    default:
      return undefined
  }
}
