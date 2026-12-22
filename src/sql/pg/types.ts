import type { ReportedType } from "../engine.ts"
import type { SqlTypeName } from "../source.ts"

/** A row of `pg_type`. */
export interface PgType {
  readonly oid: string
  readonly name: string
  readonly kind: string
  readonly category: string
  readonly element: string
  readonly base: string
  /** The labels of an enum, as a JSON array. */
  readonly labels: string | null
}

const BY_NAME: ReadonlyMap<string, SqlTypeName> = new Map(
  (
    [
      ["boolean", "bool"],
      ["number", "int2 int4 oid float4 float8"],
      ["bigint", "int8"],
      ["numeric", "numeric"],
      [
        "string",
        "text varchar bpchar char name citext xml time timetz interval inet cidr macaddr macaddr8 bit varbit money tsvector tsquery jsonpath",
      ],
      ["date", "date"],
      ["timestamp", "timestamp timestamptz"],
      ["bytes", "bytea"],
      ["json", "json jsonb"],
      ["uuid", "uuid"],
    ] as const
  ).flatMap(([type, names]) => names.split(" ").map((name) => [name, type] as const)),
)

/** What a cast to the declared type is written as. */
export const CAST: Readonly<Record<SqlTypeName, string>> = {
  boolean: "boolean",
  number: "double precision",
  bigint: "bigint",
  numeric: "numeric",
  string: "text",
  date: "date",
  timestamp: "timestamptz",
  bytes: "bytea",
  json: "jsonb",
  uuid: "uuid",
}

/** What sumak makes of a PostgreSQL type; `rows` holds it and the types it is made of. */
export function reportedType(oid: string, rows: ReadonlyMap<string, PgType>): ReportedType {
  const row = rows.get(oid)
  if (row === undefined) return { name: `type ${oid}`, type: undefined, array: false }
  if (row.kind === "d") return { ...reportedType(row.base, rows), name: row.name }
  if (row.category === "A" && row.name.startsWith("_")) {
    const element = reportedType(row.element, rows)
    return { ...element, name: `${element.name}[]`, array: true }
  }
  if (row.kind === "e") {
    const labels = JSON.parse(row.labels ?? "[]") as string[]
    return { name: row.name, type: "string", array: false, labels }
  }
  const range = row.kind === "r" || row.kind === "m"
  return { name: row.name, type: range ? "string" : BY_NAME.get(row.name), array: false }
}
