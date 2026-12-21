import {
  booleanCodec,
  dateCodec,
  jsonCodec,
  timeCodec,
  timestampCodec,
  timestamptzCodec,
  uuidCodec,
} from "./codec.ts"
import type { Codec } from "./codec.ts"
import type { ColumnDef } from "./column.ts"

/** What is wrong with a value, without the value; `undefined` when it fits. */
export type ValueCheck = (value: unknown) => string | undefined

/** Which side of a column a value is for: one the application writes, or one it reads. */
export type Side = "write" | "read"

const test =
  (accepts: (value: unknown) => boolean, message: string): ValueCheck =>
  (value) =>
    accepts(value) ? undefined : message

const INTEGERS: Readonly<Record<string, number>> = { smallint: 16, integer: 32, serial: 32 }

function integerCheck(bits: number): ValueCheck {
  const max = 2 ** (bits - 1) - 1
  const min = -(2 ** (bits - 1))
  return test(
    (v) => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max,
    `must be an integer from ${min} to ${max}`,
  )
}

const BIGINT_TEXT = /^-?0*\d{1,19}$/
const BIGINT_MAX = 9223372036854775807n
const BIGINT_MIN = -9223372036854775808n

const isBigint = (value: unknown): boolean => {
  if (typeof value === "number") return Number.isSafeInteger(value)
  if (typeof value === "string" && !BIGINT_TEXT.test(value)) return false
  if (typeof value !== "string" && typeof value !== "bigint") return false
  const n = BigInt(value)
  return n >= BIGINT_MIN && n <= BIGINT_MAX
}

const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/
const DECIMAL_READ = /^(?:-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|NaN|-?Infinity)$/i
const TIME = /^(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?|24:00(?::00(?:\.0+)?)?)$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const isNumber = (value: unknown): boolean => typeof value === "number"
const isFinite = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value)

function encodes(codec: Codec<any>, message: string): ValueCheck {
  return (value) => {
    try {
      codec.encode(value, "pg")
      return undefined
    } catch {
      return message
    }
  }
}

const TIMESTAMP_WRITE = encodes(
  timestampCodec,
  "must be a Date or an ISO-8601 string with an offset",
)
const TIMESTAMP_READ = test(
  (v) => v instanceof Date && !Number.isNaN(v.getTime()),
  "must be a valid Date",
)
const DATE_WRITE = encodes(dateCodec, "must be a YYYY-MM-DD string or a Date")
const DATE_READ: ValueCheck = (value) =>
  typeof value === "string" && DATE_WRITE(value) === undefined
    ? undefined
    : "must be a YYYY-MM-DD string"

/** The check of a type its codec identifies; `undefined` for the codec of a `customType`. */
function codecCheck(name: string, side: Side): ValueCheck | undefined {
  const write = side === "write"
  switch (name) {
    case booleanCodec.name:
      return test((v) => typeof v === "boolean", "must be a boolean")
    case timestampCodec.name:
    case timestamptzCodec.name:
      return write ? TIMESTAMP_WRITE : TIMESTAMP_READ
    case dateCodec.name:
      return write ? DATE_WRITE : DATE_READ
    case timeCodec.name:
      return test((v) => typeof v === "string" && TIME.test(v), "must be a time as HH:MM[:SS[.f]]")
    case uuidCodec.name:
      return test((v) => typeof v === "string" && UUID.test(v), "must be a UUID")
    case jsonCodec.name:
      return encodes(jsonCodec, "must be a value JSON can hold")
    case "bigint":
      return write
        ? test(isBigint, "must be an integer of at most 64 bits")
        : test((v) => typeof v === "bigint", "must be a bigint")
    case "bigint:number":
      return write
        ? test(isBigint, "must be an integer of at most 64 bits")
        : test((v) => Number.isSafeInteger(v), "must be a safe integer")
    case "numeric":
    case "numeric:number":
      if (write) {
        return test(
          (v) => isFinite(v) || (typeof v === "string" && DECIMAL.test(v)),
          "must be a finite number or a decimal string",
        )
      }
      return name === "numeric"
        ? test((v) => typeof v === "string" && DECIMAL_READ.test(v), "must be a decimal string")
        : test(isFinite, "must be a finite number")
    default:
      return undefined
  }
}

function longerThan(text: string, max: number): boolean {
  if (text.length <= max) return false
  let count = 0
  for (const _ of text) if (++count > max) return true
  return false
}

function textCheck(max: number | undefined): ValueCheck {
  if (max === undefined) return test((v) => typeof v === "string", "must be a string")
  return test(
    (v) => typeof v === "string" && !longerThan(v, max),
    `must be a string of at most ${max} character${max === 1 ? "" : "s"}`,
  )
}

function memberCheck(values: readonly string[]): ValueCheck {
  const members = new Set<unknown>(values)
  const listed = values.length <= 10
  return test(
    (v) => members.has(v),
    listed
      ? `must be one of ${values.map((v) => JSON.stringify(v)).join(", ")}`
      : `must be one of its ${values.length} values`,
  )
}

const ANY: ValueCheck = () => undefined

function scalarCheck(
  dataType: string,
  codec: string | undefined,
  oneOf: readonly string[] | undefined,
  side: Side,
): ValueCheck {
  if (oneOf !== undefined) return memberCheck(oneOf)
  const vector = /^vector\((\d+)\)$/.exec(dataType)
  if (vector !== null) {
    const size = Number(vector[1])
    return test(
      (v) => Array.isArray(v) && v.length === size && v.every(isFinite),
      `must be an array of ${size} finite numbers`,
    )
  }
  const known = codec === undefined ? undefined : codecCheck(codec, side)
  if (known !== undefined) return known
  const bits = INTEGERS[dataType]
  if (bits !== undefined) return integerCheck(bits)
  const sized = /^(?:varchar|char)(?:\((\d+)\))?$/.exec(dataType)
  if (sized !== null) return textCheck(sized[1] === undefined ? undefined : Number(sized[1]))
  switch (dataType) {
    case "text":
      return textCheck(undefined)
    case "real":
    case "double precision":
      return side === "write"
        ? test(isFinite, "must be a finite number")
        : test(isNumber, "must be a number")
    case "bytea":
      return test((v) => v instanceof Uint8Array, "must be a Uint8Array")
    default:
      return ANY
  }
}

function arrayCheck(element: ValueCheck, dims: number, elementNotNull: boolean): ValueCheck {
  const shape = dims === 1 ? "must be an array" : `must be an array of ${dims} dimensions`
  const at = (value: unknown, depth: number): string | undefined => {
    if (!Array.isArray(value)) return shape
    for (const item of value as unknown[]) {
      let message: string | undefined
      if (depth < dims) message = at(item, depth + 1)
      else if (item === null || item === undefined) {
        message = elementNotNull || item === undefined ? "holds a null element" : undefined
      } else {
        const wrong = element(item)
        message = wrong === undefined ? undefined : `holds an element that ${wrong}`
      }
      if (message !== undefined) return message
    }
    return undefined
  }
  return (value) => at(value, 1)
}

/** The check of the values of one column, `null` excluded: see {@link columnCheck}. */
function valueCheck(def: ColumnDef, side: Side): ValueCheck {
  const custom = def.dialectTypes !== undefined
  if (def.arrayDims !== undefined) {
    const element = custom
      ? ANY
      : scalarCheck(
          def.dataType.slice(0, -2 * def.arrayDims),
          def.codec?.name.replace(/\[\]$/, ""),
          def.oneOf,
          side,
        )
    return arrayCheck(element, def.arrayDims, def.elementNotNull === true)
  }
  if (custom) {
    return def.codec === timestampCodec ? codecCheck(timestampCodec.name, side)! : ANY
  }
  return scalarCheck(def.dataType, def.codec?.name, def.oneOf, side)
}

/** The check of a value of one column, `null` included. It never throws and never names the value. */
export function columnCheck(def: ColumnDef, side: Side): ValueCheck {
  const check = valueCheck(def, side)
  return (value) => {
    if (value === null) return def.isNotNull ? "must not be null" : undefined
    return check(value)
  }
}
