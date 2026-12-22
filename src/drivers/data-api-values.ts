import type { Row } from "../driver/types.ts"
import { ResultDecodeError } from "../errors.ts"
import { timestamptzCodec } from "../schema/codec.ts"
import { pgText } from "./pg-text.ts"

/** An array in an answer of the Data API: one of its lists is there. */
export interface DataApiArray {
  readonly booleanValues?: readonly (boolean | null)[] | undefined
  readonly longValues?: readonly (number | null)[] | undefined
  readonly doubleValues?: readonly (number | null)[] | undefined
  readonly stringValues?: readonly (string | null)[] | undefined
  readonly arrayValues?: readonly (DataApiArray | null)[] | undefined
}

/** A value in an answer of the Data API: one of its fields is there. */
export interface DataApiField {
  readonly isNull?: boolean | undefined
  readonly booleanValue?: boolean | undefined
  readonly longValue?: number | undefined
  readonly doubleValue?: number | undefined
  readonly stringValue?: string | undefined
  readonly blobValue?: Uint8Array | undefined
  readonly arrayValue?: DataApiArray | undefined
}

/** What sumak reads of the metadata of a column. */
export interface DataApiColumn {
  readonly name?: string | undefined
  readonly label?: string | undefined
  readonly typeName?: string | undefined
}

/** The value of a parameter sumak sends. */
export type DataApiParameterValue =
  | { isNull: true }
  | { booleanValue: boolean }
  | { longValue: number }
  | { stringValue: string }
  | { blobValue: Uint8Array }

/** A parameter sumak sends. */
export interface DataApiNamedParameter {
  name: string
  value: DataApiParameterValue
}

const isInt32 = (value: unknown): boolean => Number.isInteger(value) && value === Number(value) >> 0

/** The type PostgreSQL would give the literal, for a value that meets no column. */
function typeOf(value: unknown): string | undefined {
  switch (typeof value) {
    case "number":
      if (isInt32(value)) return "integer"
      if (Number.isSafeInteger(value)) return "bigint"
      return Number.isFinite(value) ? "numeric" : "float8"
    case "bigint":
      return "bigint"
    case "object":
      if (value instanceof Date) return "timestamptz"
      if (value === null || value instanceof Uint8Array) return undefined
      return Array.isArray(value) ? `${elementOf(value)}[]` : "jsonb"
    default:
      return undefined
  }
}

function elementOf(list: readonly unknown[]): string {
  const values = list.flat(Infinity).filter((value) => value !== null && value !== undefined)
  const [first] = values
  if (values.every((value) => typeof value === "number" || typeof value === "bigint")) {
    if (first === undefined) return "text"
    return values.every(isInt32) ? "integer" : "numeric"
  }
  if (first instanceof Uint8Array) return "bytea"
  return typeof first === "boolean" ? "boolean" : (typeOf(first) ?? "text")
}

function valueOf(value: unknown): DataApiParameterValue {
  if (typeof value === "boolean") return { booleanValue: value }
  if (Number.isSafeInteger(value)) return { longValue: value as number }
  if (value instanceof Uint8Array) return { blobValue: value }
  const text = pgText(value)
  return text === null ? { isNull: true } : { stringValue: text }
}

/** What may hold a `$1` that is no parameter, and then a parameter with the cast behind it. */
const TOKENS =
  /[eE]'(?:[^'\\]|\\[\s\S]|'')*'|'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\/|[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*|\$([A-Za-z_]\w*)?\$[\s\S]*?\$\1\$|\$(\d+)(::)?/g

/**
 * The statement with the named parameters the Data API takes: `$1` becomes `:p1`. One without a
 * cast in the text gets the type its value would have as a literal.
 */
export function dataApiStatement(
  sql: string,
  params: readonly unknown[],
): { text: string; parameters: DataApiNamedParameter[] } {
  const text = sql.replace(
    TOKENS,
    (found: string, _tag: unknown, digits: string | undefined, cast: string | undefined) => {
      if (digits === undefined) return found
      const name = `:p${digits}`
      if (cast !== undefined) return `${name}::`
      const type = typeOf(params[Number(digits) - 1])
      return type === undefined ? name : `CAST(${name} AS ${type})`
    },
  )
  return {
    text,
    parameters: params.map((value, i) => ({ name: `p${i + 1}`, value: valueOf(value) })),
  }
}

/** The types whose text is a JavaScript number; the names of serial columns are types here. */
const NUMBERS: ReadonlySet<string> = new Set([
  "int2",
  "int4",
  "smallserial",
  "serial",
  "oid",
  "float4",
  "float8",
])
const WIDE: ReadonlySet<string> = new Set(["int8", "bigserial", "numeric"])

/** The service sends a `timestamptz` in UTC and leaves the offset out. */
function instantOf(text: string): unknown {
  try {
    const known = /(?:[+-]\d\d(?::\d\d){0,2}|Z)$/.test(text)
    return timestamptzCodec.decode(known ? text : `${text}+00`, "pg")
  } catch {
    return text
  }
}

function scalarOf(value: unknown, type: string, column: string): unknown {
  if (typeof value === "string") {
    if (NUMBERS.has(type)) return Number(value)
    if (type === "json" || type === "jsonb") return JSON.parse(value) as unknown
    return type === "timestamptz" ? instantOf(value) : value
  }
  if (typeof value !== "number" || !WIDE.has(type)) return value
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
    throw new ResultDecodeError({
      codec: "bigint",
      reason: "the client rounded an integer past 2^53, so its value is not known; cast it to text",
      column,
    })
  }
  return String(value)
}

function listOf(given: DataApiArray, type: string, column: string): unknown[] {
  if (given.arrayValues !== undefined) {
    return given.arrayValues.map((item) => (item === null ? null : listOf(item, type, column)))
  }
  const list =
    given.booleanValues ?? given.longValues ?? given.doubleValues ?? given.stringValues ?? []
  return list.map((item) => scalarOf(item, type, column))
}

function fieldOf(field: DataApiField, type: string, column: string): unknown {
  if (field.isNull === true) return null
  if (field.arrayValue !== undefined) {
    return listOf(field.arrayValue, type.replace(/^_/, ""), column)
  }
  if (field.blobValue !== undefined) return field.blobValue
  const value =
    field.stringValue ?? field.longValue ?? field.doubleValue ?? field.booleanValue ?? null
  return scalarOf(value, type, column)
}

/** The rows of an answer, each value as the other PostgreSQL drivers give it. */
export function dataApiRows(
  records: readonly (readonly DataApiField[])[] = [],
  columns: readonly DataApiColumn[] = [],
): Row[] {
  const known = columns.map(({ label, name, typeName }) => ({
    column: label || (name ?? ""),
    type: (typeName ?? "").toLowerCase(),
  }))
  return records.map((record) => {
    const row: Row = {}
    for (const [i, field] of record.entries()) {
      const { column, type } = known[i]!
      row[column] = fieldOf(field, type, column)
    }
    return row
  })
}
