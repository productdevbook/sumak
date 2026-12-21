import { isPlaceholder } from "../builder/compiled.ts"
import { LateValue } from "../plugin/late-bound.ts"
import { encodeByValue, encodeParam } from "../schema/codec.ts"
import type { Codec } from "../schema/codec.ts"
import type { SQLDialect } from "../types.ts"
import { Bound, bindParam } from "../utils/bind.ts"
import { quoteStringLiteral } from "../utils/security.ts"

interface DebugValue {
  readonly value: unknown
  readonly codec: Codec | undefined
  readonly column: string | undefined
  readonly dialect: SQLDialect
}

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(Z?)$/

function bytes(value: Uint8Array, dialect: SQLDialect): string {
  let hex = ""
  for (const byte of value) hex += byte.toString(16).padStart(2, "0")
  if (dialect === "pg") return `'\\x${hex}'::bytea`
  return dialect === "mssql" ? `0x${hex}` : `X'${hex}'`
}

function text(value: string, dialect: SQLDialect, isTimestamp: boolean): string {
  const zone = dialect === "mssql" && isTimestamp ? TIMESTAMP.exec(value)?.[1] : undefined
  if (zone === undefined) return quoteStringLiteral(value, dialect)
  return `CAST('${value}' AS ${zone === "" ? "datetime2" : "datetimeoffset"})`
}

function scalar(original: unknown, encoded: unknown, dialect: SQLDialect, codec?: Codec): string {
  if (encoded === null) return "NULL"
  if (typeof original === "bigint" && String(encoded) === String(original)) return String(original)
  const isBit = typeof original === "boolean" && (encoded === 0 || encoded === 1)
  if (typeof encoded === "number" && !isBit) return String(encoded)
  if (typeof encoded === "boolean" || isBit) {
    if (dialect === "mssql") return encoded ? "1" : "0"
    return encoded ? "TRUE" : "FALSE"
  }
  if (encoded instanceof Uint8Array) return bytes(encoded, dialect)
  if (encoded instanceof Date) return text(String(encodeByValue(encoded, dialect)), dialect, true)
  const isTimestamp = original instanceof Date || codec?.name.startsWith("timestamp") === true
  return text(String(encoded), dialect, isTimestamp)
}

const isEmpty = (values: readonly unknown[]): boolean =>
  values.every((v) => Array.isArray(v) && isEmpty(v))

function array(values: readonly unknown[], dialect: SQLDialect): string {
  if (isEmpty(values)) return "'{}'"
  const items = values.map((v) => (Array.isArray(v) ? array(v, dialect) : scalar(v, v, dialect)))
  return `ARRAY[${items.join(", ")}]`
}

function arrayText(values: readonly unknown[]): string {
  const items = values.map((v) => {
    if (Array.isArray(v)) return arrayText(v)
    if (v === null) return "NULL"
    if (v instanceof Uint8Array) return `"\\\\x${bytes(v, "sqlite").slice(2, -1)}"`
    const plain = v instanceof Date ? String(encodeByValue(v, "pg")) : String(v)
    return typeof v === "number" || typeof v === "boolean"
      ? plain
      : `"${plain.replaceAll(/["\\]/g, (c) => `\\${c}`)}"`
  })
  return `{${items.join(",")}}`
}

/**
 * The value of a parameter as a literal of the dialect: what the driver would receive, written
 * into the text. For a person to read, never for a driver. @internal
 */
export function debugLiteral({ value, codec, column, dialect }: DebugValue): string {
  if (isPlaceholder(value)) return `:${value.name}`
  if (value instanceof LateValue) {
    return debugLiteral({ value: value.read(), codec: codec ?? value.codec, column, dialect })
  }
  const encoded = encodeParam(value, codec, dialect, 1, column)
  const bound = bindParam(encoded, 1, dialect)
  if (Array.isArray(bound)) {
    // ARRAY['1'] is text[]; the text form takes the type of the column, as the parameter does.
    if (codec !== undefined) return quoteStringLiteral(arrayText(bound), dialect)
    return array((encoded as Bound).value as readonly unknown[], dialect)
  }
  return encoded instanceof Bound
    ? quoteStringLiteral(String(bound), dialect)
    : scalar(value, encoded, dialect, codec)
}
