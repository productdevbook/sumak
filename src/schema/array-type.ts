import { jsonCodec } from "./codec.ts"
import type { ColumnDef } from "./column.ts"

const ELEMENT_TYPES: Readonly<Record<string, string>> = {
  integer: "int4",
  int: "int4",
  serial: "int4",
  bigint: "int8",
  bigserial: "int8",
  smallint: "int2",
  smallserial: "int2",
  real: "float4",
  "double precision": "float8",
  // A cast to char is a cast to char(1), which cuts the value; bpchar has no length.
  char: "bpchar",
  character: "bpchar",
}

const UNSIZED: ReadonlySet<string> = new Set([
  "varchar",
  "character varying",
  "char",
  "character",
  "numeric",
  "decimal",
  "timestamp",
  "timestamptz",
  "time",
  "timetz",
])

/**
 * The PostgreSQL element type a list of values of this column is bound as. A length or a precision
 * is dropped, because a cast to a sized type cuts or rounds the value. `undefined` when the column
 * has no `=` on its elements or its size cannot be dropped. @internal
 */
export function arrayElementType(def: ColumnDef): string | undefined {
  if (def.arrayDims !== undefined || def.codec === jsonCodec) return undefined
  const declared = (def.dialectTypes === undefined ? def.dataType : def.dialectTypes.pg)?.trim()
  if (declared === undefined || declared.endsWith("]")) return undefined
  const sized = /^([a-z ]+?)\s*\([^)]*\)$/i.exec(declared)
  const base = (sized?.[1] ?? declared).toLowerCase()
  if (base === "json" || base === "jsonb") return undefined
  if (sized !== null && !UNSIZED.has(base)) return undefined
  return ELEMENT_TYPES[base] ?? (sized === null ? declared : base)
}
