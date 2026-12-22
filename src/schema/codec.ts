import { InvalidArgumentError, InvalidParameterError, ResultDecodeError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import { Bound } from "../utils/bind.ts"
import { nonNegativeInteger } from "../utils/integer.ts"

/** The wire value: what a driver may be handed for one parameter. */
export type Wire = null | boolean | number | bigint | string | Date | Uint8Array

/**
 * How a column turns an application value into the value a driver binds, and what the driver
 * returns back into the application value. Both get the dialect, so one codec serves every database.
 */
export interface Codec<TApp = unknown> {
  /** Shown in errors; stable. */
  readonly name: string
  /** Application value to wire value. Never called with `null` or `undefined`. */
  encode(value: TApp, dialect: SQLDialect): Wire
  /** Driver value to application value. Never called with `null`. */
  decode(value: unknown, dialect: SQLDialect): TApp
  /** Dialects on which `encode` or `decode` returns its argument; those calls are skipped. */
  readonly passes?: {
    readonly encode?: readonly SQLDialect[]
    readonly decode?: readonly SQLDialect[]
  }
}

const ALL: readonly SQLDialect[] = ["pg", "mysql", "sqlite", "mssql"]

/** @internal */
export function refuse(reason: string): InvalidParameterError {
  return new InvalidParameterError({ position: 0, message: reason })
}

/** @internal */
export function fail(codec: string, reason: string): ResultDecodeError {
  return new ResultDecodeError({ codec, reason })
}

const DAY = 86_400_000
/** The first and the last instant whose year `toISOString()` writes with four digits. */
const YEAR_0 = -62_167_219_200_000
const YEAR_9999_END = 253_402_300_799_999

/**
 * The first 23 characters of `toISOString()`, with `separator` between day and time, and a `Z` after
 * them with `zulu`. Only for a year of four digits. The calendar is counted from 1 March of year 0,
 * so that a leap day is the last day of its year.
 */
function instantText(time: number, separator: number, zulu: boolean): string {
  const days = Math.floor(time / DAY)
  const ms = (time - days * DAY) | 0
  const z = days + 719_468
  const era = Math.floor(z / 146_097)
  const doe = z - era * 146_097
  const yoe = ((doe - ((doe / 1460) | 0) + ((doe / 36_524) | 0) - ((doe / 146_096) | 0)) / 365) | 0
  const doy = doe - (365 * yoe + (yoe >> 2) - ((yoe / 100) | 0))
  const mp = ((5 * doy + 2) / 153) | 0
  const day = doy - (((153 * mp + 2) / 5) | 0) + 1
  const month = mp < 10 ? mp + 3 : mp - 9
  const year = yoe + era * 400 + (month < 3 ? 1 : 0)
  const century = (year / 100) | 0
  const short = year - century * 100
  const hour = (ms / 3_600_000) | 0
  const minute = ((ms / 60_000) | 0) % 60
  const second = ((ms / 1000) | 0) % 60
  const milli = ms % 1000
  const y1 = 48 + ((century / 10) | 0)
  const y2 = 48 + (century % 10)
  const y3 = 48 + ((short / 10) | 0)
  const y4 = 48 + (short % 10)
  const m1 = 48 + ((month / 10) | 0)
  const m2 = 48 + (month % 10)
  const d1 = 48 + ((day / 10) | 0)
  const d2 = 48 + (day % 10)
  const h1 = 48 + ((hour / 10) | 0)
  const h2 = 48 + (hour % 10)
  const i1 = 48 + ((minute / 10) | 0)
  const i2 = 48 + (minute % 10)
  const s1 = 48 + ((second / 10) | 0)
  const s2 = 48 + (second % 10)
  const f1 = 48 + ((milli / 100) | 0)
  const f2 = 48 + (((milli / 10) | 0) % 10)
  const f3 = 48 + (milli % 10)
  // prettier-ignore
  return zulu
    ? String.fromCharCode(y1, y2, y3, y4, 45, m1, m2, 45, d1, d2, separator, h1, h2, 58, i1, i2, 58, s1, s2, 46, f1, f2, f3, 90)
    : String.fromCharCode(y1, y2, y3, y4, 45, m1, m2, 45, d1, d2, separator, h1, h2, 58, i1, i2, 58, s1, s2, 46, f1, f2, f3)
}

/** The text a timestamp is bound as. @internal */
export function timestampWire(date: Date, dialect: SQLDialect, zoned: boolean): string {
  const spaced = dialect === "mysql"
  const cut = spaced || (dialect === "mssql" && !zoned)
  const time = date.getTime()
  if (time >= YEAR_0 && time <= YEAR_9999_END) return instantText(time, spaced ? 32 : 84, !cut)
  const iso = date.toISOString()
  if (spaced) return `${iso.slice(0, 10)} ${iso.slice(11, 23)}`
  return cut ? iso.slice(0, 23) : iso
}

const WITH_OFFSET =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/i

const TAKES_INSTANT = "takes a Date or an ISO-8601 string with an offset"

function instantOf(value: unknown): Date {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw refuse(TAKES_INSTANT)
    return value
  }
  if (typeof value === "string" && WITH_OFFSET.test(value)) {
    const date = new Date(value.replace(" ", "T"))
    if (!Number.isNaN(date.getTime())) return date
  }
  throw refuse(TAKES_INSTANT)
}

const TEXT_INSTANT =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?)?$/i

function readInstant(codec: string, value: unknown): Date {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw fail(codec, "the driver returned an invalid Date")
    return value
  }
  if (typeof value !== "string") throw fail(codec, `the driver returned a ${typeof value}`)
  const text = value.trim()
  if (/^-?infinity$/i.test(text)) throw fail(codec, "infinity is not a Date; use customType")
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return new Date(`${text}T00:00:00.000Z`)
  const m = TEXT_INSTANT.exec(text)
  if (m === null) throw fail(codec, "the text is not a timestamp")
  const zone = m[5]
  let offset = "Z"
  if (zone !== undefined && zone.toUpperCase() !== "Z") {
    const digits = zone.slice(1).replace(":", "")
    offset = `${zone[0]}${digits.slice(0, 2)}:${digits.slice(2).padEnd(2, "0")}`
  }
  const date = new Date(
    `${m[1]}T${m[2]}:${m[3] ?? "00"}.${(m[4] ?? "").slice(0, 3).padEnd(3, "0")}${offset}`,
  )
  if (Number.isNaN(date.getTime())) throw fail(codec, "the text is not a timestamp")
  return date
}

export const booleanCodec: Codec<boolean> = {
  name: "boolean",
  encode: (value, dialect) => (dialect === "sqlite" ? (value ? 1 : 0) : value),
  decode(value, dialect) {
    if (typeof value === "boolean") return value
    if (typeof value === "number") return value !== 0
    if (typeof value === "bigint") return value !== 0n
    throw fail("boolean", `the ${dialect} driver returned a ${typeof value}, not 0 or 1`)
  },
  passes: { encode: ["pg", "mysql", "mssql"], decode: ["pg", "mssql"] },
}

export const timestampCodec: Codec<Date | string> = {
  name: "timestamp",
  encode: (value, dialect) => timestampWire(instantOf(value), dialect, false),
  decode: (value) => readInstant("timestamp", value),
}

export const timestamptzCodec: Codec<Date | string> = {
  name: "timestamptz",
  encode: (value, dialect) => timestampWire(instantOf(value), dialect, true),
  decode: (value) => readInstant("timestamptz", value),
}

const TAKES_DAY = "takes a YYYY-MM-DD string or a Date"

export const dateCodec: Codec<string | Date> = {
  name: "date",
  encode(value) {
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) throw refuse(TAKES_DAY)
      return value.toISOString().slice(0, 10)
    }
    if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
      const day = new Date(`${value}T00:00:00.000Z`)
      if (!Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value) return value
    }
    throw refuse(TAKES_DAY)
  },
  decode(value) {
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) throw fail("date", "the driver returned an invalid Date")
      return value.toISOString().slice(0, 10)
    }
    if (typeof value === "string") {
      if (/^-?infinity$/i.test(value)) throw fail("date", "infinity is not a date; use customType")
      if (/^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10)
    }
    throw fail("date", `the driver returned a ${typeof value} that is not a date`)
  },
}

export const timeCodec: Codec<string> = {
  name: "time",
  encode: (value) => value,
  decode(value) {
    if (value instanceof Date) return value.toISOString().slice(11, 23)
    return value as string
  },
  passes: { encode: ALL, decode: ["pg", "mysql", "sqlite"] },
}

export const uuidCodec: Codec<string> = {
  name: "uuid",
  encode: (value) => value,
  decode: (value, dialect) =>
    dialect === "mssql" && typeof value === "string" ? value.toLowerCase() : (value as string),
  passes: { encode: ALL, decode: ["pg", "mysql", "sqlite"] },
}

export const jsonCodec: Codec<unknown> = {
  name: "json",
  encode(value) {
    if (
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      !(value instanceof Date)
    ) {
      const proto = Object.getPrototypeOf(value) as unknown
      if (proto !== Object.prototype && proto !== null) throw refuse("takes a value JSON can hold")
    }
    let text: string | undefined
    try {
      text = JSON.stringify(value)
    } catch {
      text = undefined
    }
    if (text === undefined) throw refuse("takes a value JSON can hold")
    return text
  },
  decode(value, dialect) {
    if (dialect === "pg" || dialect === "mysql" || typeof value !== "string") return value
    return parseJson("json", value)
  },
  passes: { decode: ["pg", "mysql"] },
}

/** Parses JSON text a driver returned. @internal */
export function parseJson(codec: string, text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // The engine's SyntaxError quotes the text, which is a value of a row.
    throw fail(codec, "the text is not valid JSON")
  }
}

const INTEGER_TEXT = /^-?\d+$/

function integerOf(codec: string, value: unknown): bigint {
  if (typeof value === "bigint") return value
  if (typeof value === "number" && Number.isInteger(value)) return BigInt(value)
  if (typeof value === "string" && INTEGER_TEXT.test(value)) return BigInt(value)
  throw fail(codec, `the driver returned a ${typeof value} that is not an integer`)
}

function encodeInteger(value: unknown): string {
  if (typeof value === "bigint") return value.toString()
  if (typeof value === "number" && Number.isInteger(value)) return String(value)
  if (typeof value === "string" && INTEGER_TEXT.test(value)) return value
  throw refuse("takes a bigint, an integer number or a decimal string")
}

export const bigintCodec: Codec<bigint | number | string> = {
  name: "bigint",
  encode: encodeInteger,
  decode: (value) => integerOf("bigint", value),
}

export const bigintNumberCodec: Codec<bigint | number | string> = {
  name: "bigint:number",
  encode: encodeInteger,
  decode(value) {
    const n = integerOf("bigint:number", value)
    if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < -BigInt(Number.MAX_SAFE_INTEGER)) {
      throw fail("bigint:number", "the value is outside ±2^53; declare the column as bigint()")
    }
    return Number(n) as unknown as bigint
  },
}

function digitsOf(text: string): number {
  return text.replace(/\D/g, "").replace(/^0+/, "").length
}

const unscaled = new WeakSet<Codec<any>>()

/** `numeric` read as text; SQLite and SQL Server hand back a double, which is exact to 15 digits. */
export function numericCodec(scale?: number): Codec<string | number> {
  const codec: Codec<string | number> = {
    name: "numeric",
    encode: (value) => value,
    decode(value, dialect) {
      if (typeof value === "bigint") {
        return scale ? `${value}.${"0".repeat(scale)}` : value.toString()
      }
      if (typeof value !== "number") return value as string
      if (dialect === "pg" || dialect === "mysql") return String(value)
      if (!Number.isFinite(value))
        throw fail("numeric", "the driver returned a number that is not finite")
      const text = scale === undefined ? String(value) : value.toFixed(scale)
      if (digitsOf(text) > 15) {
        throw fail(
          "numeric",
          `${dialect} returns a double, which keeps 15 digits; the value has more`,
        )
      }
      return text
    },
    passes: { encode: ALL, decode: ["pg", "mysql"] },
  }
  if (scale === undefined) unscaled.add(codec)
  return codec
}

/** The decimal text of a double, without an exponent. */
function plainText(value: number): string {
  const text = String(value)
  if (!text.includes("e")) return text
  if (Math.abs(value) >= 1) return BigInt(value).toString()
  return value.toFixed(20).replace(/\.?0+$/, "")
}

/** A sum of doubles ends in digits no value had: 0.1 + 0.2 is 0.30000000000000004. */
const unscaledTotalCodec: Codec<any> = {
  name: "numeric",
  encode: (value) => value,
  decode: (value, dialect) =>
    typeof value === "number" && Number.isFinite(value) && !Number.isInteger(value)
      ? plainText(Number(value.toPrecision(15)))
      : anyNumericCodec.decode(value, dialect),
  passes: { encode: ALL, decode: ["pg", "mysql"] },
}

/** `numeric` values whose scales differ. @internal */
export const anyNumericCodec: Codec<string | number> = numericCodec()

/** The codec of the sum of a column with this codec. @internal */
export function sumCodecOf(codec: Codec<any>): Codec<any> {
  if (unscaled.has(codec)) return unscaledTotalCodec
  return codec.name === "bigint:number" || codec.name === "numeric:number" ? exactTotalCodec : codec
}

/**
 * The average of a `numeric()` column: text like the column, but rounded by nature, so a double
 * SQLite and SQL Server return is not refused for its digits. @internal
 */
export const averageCodec: Codec<string> = {
  name: "numeric",
  encode: (value) => value,
  decode(value) {
    if (typeof value === "string") return value
    if (typeof value === "bigint") return value.toString()
    if (typeof value === "number" && Number.isFinite(value)) return plainText(value)
    throw fail("numeric", "the value is not a finite number")
  },
  passes: { encode: ALL },
}

export const numericNumberCodec: Codec<string | number> = {
  name: "numeric:number",
  encode: (value) => value,
  decode(value) {
    const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN
    if (!Number.isFinite(n)) throw fail("numeric:number", "the value is not a finite number")
    return n
  },
  passes: { encode: ALL },
}

/**
 * What a LIMIT or OFFSET parameter must be. Unlike a column's codec it also sees `null`: PostgreSQL
 * and MySQL read some wrong values as "no limit". @internal
 */
export class RowCountCodec implements Codec<number> {
  readonly name = "row count"
  readonly #method: string
  readonly #positive: boolean

  constructor(method: string, positive = false) {
    this.#method = method
    this.#positive = positive
  }

  encode(value: number): number {
    const count = nonNegativeInteger(value, this.#method)
    if (count === 0 && this.#positive) {
      throw new InvalidArgumentError(
        `${this.#method} needs a positive integer in FETCH NEXT on SQL Server, got 0`,
      )
    }
    return count
  }

  decode(value: unknown): number {
    return value as number
  }
}

/** Tags of computed columns: what an aggregate or a JSON function returns. @internal */
export const countCodec: Codec<number> = {
  name: "count",
  encode: (value) => value,
  decode(value) {
    const n =
      typeof value === "number"
        ? value
        : typeof value === "bigint"
          ? Number(value)
          : typeof value === "string"
            ? Number(value)
            : NaN
    if (!Number.isSafeInteger(n)) throw fail("count", "the count is not a safe integer")
    return n
  },
  passes: { encode: ALL },
}

export const measureCodec: Codec<number> = {
  name: "number",
  encode: (value) => value,
  decode(value) {
    const n =
      typeof value === "number"
        ? value
        : typeof value === "bigint"
          ? Number(value)
          : typeof value === "string"
            ? Number(value)
            : NaN
    if (!Number.isFinite(n)) throw fail("number", "the value is not a finite number")
    return n
  },
  passes: { encode: ALL },
}

function totalOf(value: unknown, exact: boolean): number {
  const n = measureCodec.decode(value, "pg")
  if ((exact || typeof value !== "number") && Math.abs(n) > Number.MAX_SAFE_INTEGER) {
    throw fail("number", "the total is outside ±2^53")
  }
  return n
}

/** `sum()` as a number: text and a `bigint` only when a number holds them. @internal */
export const totalCodec: Codec<number> = {
  name: "number",
  encode: (value) => value,
  decode: (value) => totalOf(value, false),
  passes: { encode: ALL },
}

/** `sum()` of whole numbers or of a `numeric` column: a double beyond 2^53 was rounded. @internal */
export const exactTotalCodec: Codec<number> = {
  name: "number",
  encode: (value) => value,
  decode: (value) => totalOf(value, true),
  passes: { encode: ALL },
}

const WHOLE_TEXT = /^-?\d+(?:\.0*)?$/

function numberOf(value: unknown): number {
  if (typeof value === "number") return value
  if (typeof value !== "string" && typeof value !== "bigint") {
    throw fail("number", `the driver returned a ${typeof value}`)
  }
  const n = value === "" ? NaN : Number(value)
  if (Number.isNaN(n) && value !== "NaN") throw fail("number", "the value is not a number")
  return n
}

/** A number that is rounded by nature, such as a variance: text of any size is one. @internal */
export const roundedCodec: Codec<number> = {
  name: "number",
  encode: (value) => value,
  decode: numberOf,
  passes: { encode: ALL },
}

/** A computed number: a client's own number as it is, text only when a number holds it. @internal */
export const numberCodec: Codec<number> = {
  name: "number",
  encode: (value) => value,
  decode(value) {
    const n = numberOf(value)
    if (typeof value !== "number" && !Number.isSafeInteger(n) && WHOLE_TEXT.test(String(value))) {
      throw fail("number", "the value is a whole number outside ±2^53")
    }
    return n
  },
  passes: { encode: ALL },
}

/** A computed boolean: only PostgreSQL returns one, SQL Server a `CASE` of 1 and 0. @internal */
export const booleanResultCodec: Codec<boolean> = {
  name: "boolean",
  encode: (value, dialect) => booleanCodec.encode(value, dialect),
  decode: (value, dialect) =>
    value === "0" || value === "1" ? value === "1" : booleanCodec.decode(value, dialect),
  passes: { encode: ["pg", "mysql", "mssql"], decode: ["pg"] },
}

export const jsonResultCodec: Codec<unknown> = {
  name: "json",
  encode: (value) => value as Wire,
  decode(value, dialect) {
    if (dialect !== "sqlite" && dialect !== "mssql") return value
    return typeof value === "string" ? parseJson("json", value) : value
  },
  passes: { encode: ALL, decode: ["pg", "mysql"] },
}

/** What a value with no column behind it becomes: a boolean on SQLite, a Date as UTC text. @internal */
export function encodeByValue(value: unknown, dialect: SQLDialect): unknown {
  if (typeof value === "boolean") return dialect === "sqlite" ? (value ? 1 : 0) : value
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return timestampWire(value, dialect, false)
  }
  return value
}

/**
 * The value a driver receives for one parameter before the allow-list check: the column's codec
 * encodes it, or its JavaScript type does when no column is behind it. @internal
 */
export function encodeParam(
  value: unknown,
  codec: Codec | undefined,
  dialect: SQLDialect,
  position: number,
  column: string | undefined,
): unknown {
  if (codec instanceof RowCountCodec) return codec.encode(value as number)
  if (value === null || value === undefined) return value
  if (codec === undefined) return encodeByValue(value, dialect)
  if (codec.passes?.encode?.includes(dialect)) return value
  if (value instanceof Bound) return value
  try {
    return codec.encode(value, dialect)
  } catch (error) {
    if (!(error instanceof InvalidParameterError)) throw error
    const subject = column === undefined ? `parameter ${position}` : `"${column}"`
    throw new InvalidParameterError({ position, message: `${subject} ${error.message}` })
  }
}

function isList(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

type Delimiter = "," | ":"

/** PostGIS gives its types ":" between the elements of an array; every other type here has ",". */
const delimiterOf = (type: string | undefined): Delimiter =>
  type !== undefined && /^(?:geometry|geography)\b/.test(type) ? ":" : ","

function delimited(values: readonly unknown[], delimiter: Delimiter): string {
  const items = values.map((v) => {
    if (isList(v)) return delimited(v, delimiter)
    if (v === null) return "NULL"
    if (typeof v !== "string") throw refuse("takes an array of text")
    return `"${v.replace(/["\\]/g, "\\$&")}"`
  })
  return `{${items.join(delimiter)}}`
}

/** Encoded elements as one array parameter: the drivers write the "," form only. @internal */
export function arrayParam(type: string | undefined, values: readonly unknown[]): Bound | string {
  const delimiter = delimiterOf(type)
  return delimiter === "," ? new Bound("array", values) : delimited(values, delimiter)
}

/** postgres.js and PGlite split every array at ",", so a list of PostGIS values is one string. */
function splitElements(list: readonly unknown[]): unknown[] {
  return list.flatMap((v) => {
    if (isList(v)) return [splitElements(v)]
    if (typeof v !== "string") return [v]
    return v.split(":").map((part) => (part === "NULL" ? null : part))
  })
}

/** Reads a PostgreSQL array literal such as `{1,NULL,"a b",{2}}` into nested arrays of strings. */
export function parseArrayLiteral(
  codec: string,
  text: string,
  delimiter: Delimiter = ",",
): unknown[] {
  let i = 0
  const bad = (): never => {
    throw fail(codec, "the driver returned text that is not a PostgreSQL array")
  }
  const list = (): unknown[] => {
    if (text[i] !== "{") bad()
    i++
    const out: unknown[] = []
    if (text[i] === "}") {
      i++
      return out
    }
    for (;;) {
      const c = text[i]
      if (c === "{") {
        out.push(list())
      } else if (c === '"') {
        i++
        let s = ""
        while (i < text.length && text[i] !== '"') {
          if (text[i] === "\\") i++
          s += text[i] ?? ""
          i++
        }
        if (text[i] !== '"') bad()
        i++
        out.push(s)
      } else {
        const start = i
        while (i < text.length && text[i] !== delimiter && text[i] !== "}") i++
        const s = text.slice(start, i)
        if (s === "") bad()
        out.push(s === "NULL" ? null : s)
      }
      if (text[i] === delimiter) {
        i++
        continue
      }
      if (text[i] === "}") {
        i++
        return out
      }
      bad()
    }
  }
  const result = list()
  if (i !== text.length) bad()
  return result
}

function mapNested(
  value: unknown[],
  depth: number,
  dims: number,
  leaf: (v: unknown) => unknown,
  nest: boolean,
): unknown[] {
  return value.map((v) => {
    if (v === null || v === undefined) return v
    if (isList(v) && (depth < dims || !nest)) return mapNested(v, depth + 1, dims, leaf, nest)
    return leaf(v)
  })
}

const elementCodecs = new WeakMap<object, Codec>()

/**
 * An array column of `dims` dimensions: the element codec runs on every element, a NULL stays NULL.
 * `type` is the database type of an element. @internal
 */
export function arrayCodec(
  element: Codec | undefined,
  dims: number,
  type: string | undefined = element?.name,
): Codec<unknown[]> {
  const name = `${element?.name ?? "value"}[]`
  const codec: Codec<unknown[]> = {
    name,
    encode(value, dialect) {
      if (!isList(value)) throw refuse("takes an array")
      const leaf =
        element === undefined ? (v: unknown) => v : (v: unknown) => element.encode(v, dialect)
      return arrayParam(
        type,
        mapNested(value, 1, dims, leaf, element !== undefined),
      ) as unknown as Wire
    },
    decode(value, dialect) {
      let list: unknown
      const delimiter = delimiterOf(type)
      if (typeof value === "string") list = parseArrayLiteral(name, value, delimiter)
      else if (isList(value)) list = delimiter === "," ? value : splitElements(value)
      else if (typeof value === "object" && value !== null && !(value instanceof Uint8Array)) {
        list = Object.keys(value)
          .filter((k) => /^\d+$/.test(k))
          .sort((a, b) => Number(a) - Number(b))
          .map((k) => (value as Record<string, unknown>)[k])
      } else throw fail(name, `the driver returned a ${typeof value}, not an array`)
      const leaf =
        element === undefined ? (v: unknown) => v : (v: unknown) => element.decode(v, dialect)
      return mapNested(list as unknown[], 1, dims, leaf, element !== undefined)
    },
  }
  if (element !== undefined) elementCodecs.set(codec, element)
  return codec
}

/** The codec of one element of an array column. @internal */
export function elementCodecOf(codec: Codec): Codec | undefined {
  return elementCodecs.get(codec)
}

/** A pgvector value with no column behind it, as an operand of a distance. @internal */
export const vectorOperandCodec: Codec<readonly number[]> = {
  name: "vector",
  encode(value) {
    if (
      !Array.isArray(value) ||
      value.length === 0 ||
      !value.every((n) => typeof n === "number" && Number.isFinite(n))
    ) {
      throw refuse("takes an array of finite numbers, at least one")
    }
    return `[${value.join(",")}]`
  },
  decode: (value) => value as readonly number[],
}

/** A pgvector value: `[1,2,3]` on the wire, `number[]` in the application. @internal */
export function vectorCodec(size: number): Codec<number[]> {
  const takes = `takes an array of ${size} finite numbers`
  return {
    name: `vector(${size})`,
    encode(value) {
      if (
        !Array.isArray(value) ||
        value.length !== size ||
        !value.every((n) => typeof n === "number" && Number.isFinite(n))
      ) {
        throw refuse(takes)
      }
      return `[${value.join(",")}]`
    },
    decode(value) {
      let items: unknown
      if (typeof value === "string") {
        const text = value.trim()
        if (!text.startsWith("[") || !text.endsWith("]")) {
          throw fail(`vector(${size})`, "the text is not a vector")
        }
        const inner = text.slice(1, -1).trim()
        items = inner === "" ? [] : inner.split(",").map((s) => (s.trim() === "" ? NaN : Number(s)))
      } else items = value
      if (
        !Array.isArray(items) ||
        !items.every((n) => typeof n === "number" && Number.isFinite(n))
      ) {
        throw fail(`vector(${size})`, "the value is not a list of finite numbers")
      }
      if (items.length !== size) {
        throw fail(`vector(${size})`, `the vector has ${items.length} elements, the column ${size}`)
      }
      return items
    },
  }
}
