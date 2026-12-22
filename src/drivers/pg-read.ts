import { parseArrayLiteral, timestamptzCodec } from "../schema/codec.ts"

type Read = (text: string) => unknown

const asText: Read = (text) => text

function bytesOf(text: string): unknown {
  if (!text.startsWith("\\x")) return text
  const bytes = new Uint8Array((text.length - 2) / 2)
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(text.slice(2 + i * 2, 4 + i * 2), 16)
  }
  return bytes
}

/** `infinity` and years before Christ have no Date: they stay text. */
function instantOf(text: string): unknown {
  try {
    return timestamptzCodec.decode(text, "pg")
  } catch {
    return text
  }
}

const toBoolean: Read = (text) => text === "t"
const parseJson: Read = (text) => JSON.parse(text) as unknown

/** By oid: how a value is read; every other type is returned as its text. */
const VALUES: Readonly<Record<number, Read>> = {
  16: toBoolean,
  17: bytesOf,
  21: Number,
  23: Number,
  26: Number,
  114: parseJson,
  700: Number,
  701: Number,
  1184: instantOf,
  3802: parseJson,
}

/** The oid of an array type to the reader of its elements. */
const ARRAYS: Readonly<Record<number, Read>> = {
  199: parseJson,
  1000: toBoolean,
  1001: bytesOf,
  1005: Number,
  1007: Number,
  1009: asText,
  1014: asText,
  1015: asText,
  1016: asText,
  1021: Number,
  1022: Number,
  1028: Number,
  1115: asText,
  1182: asText,
  1183: asText,
  1185: instantOf,
  1187: asText,
  1231: asText,
  2951: asText,
  3807: parseJson,
}

const each = (list: readonly unknown[], read: Read): unknown[] =>
  list.map((item) =>
    Array.isArray(item) ? each(item, read) : item === null ? null : read(item as string),
  )

/**
 * How the text PostgreSQL sent for a value of type `oid` is read. `int8` and `numeric` stay text to
 * keep every digit, dates and intervals so that no time zone changes them.
 */
export function pgReader(oid: number): Read {
  const element = ARRAYS[oid]
  if (element) return (text) => each(parseArrayLiteral("array", text), element)
  return VALUES[oid] ?? asText
}
