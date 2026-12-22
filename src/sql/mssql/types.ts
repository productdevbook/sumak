import type { ReportedType } from "../engine.ts"
import type { SqlTypeName } from "../source.ts"

const TEXT: readonly SqlTypeName[] = ["json"]

const BY_NAME: ReadonlyMap<string, SqlTypeName> = new Map(
  (
    [
      ["boolean", "bit"],
      ["number", "tinyint smallint int real float"],
      ["bigint", "bigint"],
      ["numeric", "decimal numeric money smallmoney"],
      ["string", "char varchar nchar nvarchar text ntext xml sysname"],
      ["date", "date"],
      ["timestamp", "datetime datetime2 smalldatetime datetimeoffset"],
      ["bytes", "binary varbinary image timestamp rowversion"],
      ["uuid", "uniqueidentifier"],
    ] as const
  ).flatMap(([type, names]) => names.split(" ").map((name) => [name, type] as const)),
)

/** What sumak makes of a SQL Server type such as `nvarchar(50)`. */
export function reportedType(name: string): ReportedType {
  const type = BY_NAME.get(name.replace(/\(.*/s, "").trim().toLowerCase())
  return { name, type, array: false, ...(type === "string" ? { also: TEXT } : {}) }
}

/** What a parameter declared as each type is described as. */
export const DECLARED: Readonly<Record<SqlTypeName, string>> = {
  boolean: "bit",
  number: "float",
  bigint: "bigint",
  numeric: "numeric(38, 10)",
  string: "nvarchar(4000)",
  date: "date",
  timestamp: "datetimeoffset",
  bytes: "varbinary(max)",
  json: "nvarchar(max)",
  uuid: "uniqueidentifier",
}
