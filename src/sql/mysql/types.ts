import type { ReportedType } from "../engine.ts"
import type { SqlTypeName } from "../source.ts"

/** What mysql2 tells of a result column, before a row is read. */
export interface FieldInfo {
  readonly name: string
  readonly schema: string
  readonly orgTable: string
  readonly orgName: string
  readonly columnType: number
  readonly columnLength: number
  readonly characterSet: number
  readonly flags: number
  /** MariaDB marks its JSON columns, which are text, with `"json"`. */
  readonly extendedFormat?: string
}

export const NOT_NULL_FLAG = 1
const UNSIGNED_FLAG = 32
const BINARY_CHARSET = 63

const INTEGER: readonly SqlTypeName[] = ["boolean"]
const TEXT: readonly SqlTypeName[] = ["json", "uuid"]

/** The type codes of the protocol. */
const BY_CODE: ReadonlyMap<number, readonly [string, SqlTypeName | undefined, "text"?]> = new Map([
  [0, ["decimal", "numeric"]],
  [1, ["tinyint", "number"]],
  [2, ["smallint", "number"]],
  [3, ["int", "number"]],
  [4, ["float", "number"]],
  [5, ["double", "number"]],
  [6, ["null", undefined]],
  [7, ["timestamp", "timestamp"]],
  [8, ["bigint", "bigint"]],
  [9, ["mediumint", "number"]],
  [10, ["date", "date"]],
  [11, ["time", "string"]],
  [12, ["datetime", "timestamp"]],
  [13, ["year", "number"]],
  [14, ["date", "date"]],
  [15, ["varchar", "string", "text"]],
  [16, ["bit", undefined]],
  [242, ["vector", undefined]],
  [245, ["json", "json"]],
  [246, ["decimal", "numeric"]],
  [247, ["enum", "string"]],
  [248, ["set", "string"]],
  [249, ["tinytext", "string", "text"]],
  [250, ["mediumtext", "string", "text"]],
  [251, ["longtext", "string", "text"]],
  [252, ["text", "string", "text"]],
  [253, ["varchar", "string", "text"]],
  [254, ["char", "string", "text"]],
  [255, ["geometry", undefined]],
])

export function reportedType(field: FieldInfo): ReportedType {
  const [name, type, text] = BY_CODE.get(field.columnType) ?? [
    `type ${field.columnType}`,
    undefined,
  ]
  if (field.extendedFormat === "json") return { name: "json", type: "json", array: false }
  if (text !== undefined) {
    return field.characterSet === BINARY_CHARSET
      ? { name: "binary", type: "bytes", array: false }
      : { name, type, array: false, also: TEXT }
  }
  const integer = type === "number" && name !== "float" && name !== "double"
  return { name, type, array: false, ...(integer || type === "bigint" ? { also: INTEGER } : {}) }
}

/** Whether two columns have the very same type. */
export function sameType(a: FieldInfo, b: FieldInfo): boolean {
  return (
    a.columnType === b.columnType &&
    a.columnLength === b.columnLength &&
    a.characterSet === b.characterSet &&
    (a.flags & UNSIGNED_FLAG) === (b.flags & UNSIGNED_FLAG)
  )
}

/** A value of each type, for `EXPLAIN`, which takes no placeholders. */
export const SAMPLE: Readonly<Record<SqlTypeName, string>> = {
  boolean: "TRUE",
  number: "1",
  bigint: "1",
  numeric: "1",
  string: "'1'",
  date: "'2000-01-01'",
  timestamp: "'2000-01-01 00:00:00'",
  bytes: "x'31'",
  json: "'1'",
  uuid: "'00000000-0000-0000-0000-000000000000'",
}
