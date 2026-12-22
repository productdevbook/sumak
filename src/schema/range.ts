import {
  anyNumericCodec,
  bigintCodec,
  dateCodec,
  fail,
  refuse,
  timestampCodec,
  timestamptzCodec,
} from "./codec.ts"
import type { Codec } from "./codec.ts"
import { ColumnBuilder } from "./column.ts"
import type { NullableColumn } from "./column.ts"

/** Which ends belong to a range: `[` and `]` do, `(` and `)` do not. */
export type RangeBounds = "[)" | "[]" | "(]" | "()"

/** A range that holds at least one value. `from` or `to` is `null` where the range has no end. */
export interface BoundedRange<T> {
  readonly from: T | null
  readonly to: T | null
  readonly bounds: RangeBounds
  readonly empty?: undefined
}

/** The range that holds no value. */
export interface EmptyRange {
  readonly empty: true
}

/**
 * What a range column with `{ mode: "object" }` reads. Test `empty` before `from` and `to`.
 *
 * @example
 * ```ts
 * import type { Range } from "sumak/pg"
 *
 * const label = (during: Range<Date>) =>
 *   during.empty ? "never" : `from ${during.from?.toISOString() ?? "the beginning"}`
 * ```
 */
export type Range<T> = BoundedRange<T> | EmptyRange

/** A range as it is written: `bounds` is `"[)"` when it is left out. */
export type RangeInput<T> =
  | (Omit<BoundedRange<T>, "bounds"> & { readonly bounds?: RangeBounds | undefined })
  | EmptyRange

/** A multirange as it is written: a list of ranges, none of them empty. */
export type MultirangeInput<T> = readonly Exclude<RangeInput<T>, EmptyRange>[]

/** A range column factory. Without `{ mode: "object" }` a value is the text PostgreSQL prints. */
export interface RangeFactory<T, I = T> {
  (): NullableColumn<string>
  (options: { readonly mode: "string" }): NullableColumn<string>
  (options: { readonly mode: "object" }): NullableColumn<Range<T>, RangeInput<I>, RangeInput<I>>
}

/** A multirange column factory. Without `{ mode: "object" }` a value is the text PostgreSQL prints. */
export interface MultirangeFactory<T, I = T> {
  (): NullableColumn<string>
  (options: { readonly mode: "string" }): NullableColumn<string>
  (options: {
    readonly mode: "object"
  }): NullableColumn<BoundedRange<T>[], MultirangeInput<I>, MultirangeInput<I>>
}

/** @internal */
export type Subtype = "int4" | "int8" | "num" | "ts" | "tstz" | "date"

const INT4_MAX = 2147483647

const int4Codec: Codec<number> = {
  name: "integer",
  encode(value) {
    if (!Number.isInteger(value) || value > INT4_MAX || value < -INT4_MAX - 1) {
      throw refuse("takes an integer of 32 bits")
    }
    return value
  },
  decode: Number,
}

const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i

const decimalCodec: Codec<string | number> = {
  name: "numeric",
  encode(value) {
    if ((typeof value !== "number" && typeof value !== "string") || !DECIMAL.test(String(value))) {
      throw refuse("takes a finite number or a decimal string")
    }
    return String(value)
  },
  decode: (value, dialect) => anyNumericCodec.decode(value, dialect),
}

/** The codec of the values a range is made of, and the type PostgreSQL calls them. @internal */
export function elementOf(subtype: Subtype): { readonly codec: Codec<any>; readonly type: string } {
  switch (subtype) {
    case "int4":
      return { codec: int4Codec, type: "integer" }
    case "int8":
      return { codec: bigintCodec, type: "bigint" }
    case "num":
      return { codec: decimalCodec, type: "numeric" }
    case "ts":
      return { codec: timestampCodec, type: "timestamp" }
    case "tstz":
      return { codec: timestamptzCodec, type: "timestamptz" }
    case "date":
      return { codec: dateCodec, type: "date" }
  }
}

/** The subtype behind a range or multirange type; `undefined` for every other type. @internal */
export function rangeTypeOf(
  dataType: string | undefined,
): { readonly subtype: Subtype; readonly multi: boolean } | undefined {
  const m = /^(int4|int8|num|ts|tstz|date)(multi)?range$/.exec(dataType ?? "")
  return m === null ? undefined : { subtype: m[1] as Subtype, multi: m[2] !== undefined }
}

const BOUNDS: ReadonlySet<unknown> = new Set(["[)", "[]", "(]", "()"])
const TAKES_RANGE =
  'takes { from, to, bounds } with null for an open end and bounds "[)", "[]", "(]" or "()", or { empty: true }'
const TAKES_RANGES = "takes an array of ranges, none of them empty"

function printRange(value: unknown, element: Codec<any>): string {
  if (typeof value !== "object" || value === null) throw refuse(TAKES_RANGE)
  const { from, to, bounds = "[)", empty } = value as Record<string, unknown>
  if (empty === true && from === undefined && to === undefined) return "empty"
  if (empty !== undefined || from === undefined || to === undefined || !BOUNDS.has(bounds)) {
    throw refuse(TAKES_RANGE)
  }
  // No codec of an element writes a character that a range literal would need quotes for.
  const end = (v: unknown): string => (v === null ? "" : String(element.encode(v, "pg")))
  const [open, close] = bounds as string
  return `${open}${end(from)},${end(to)}${close}`
}

/** Reads range literals such as `["2024-01-01 00:00:00+00",)` from `text`, one or a list. */
class RangeReader {
  readonly #codec: string
  readonly #text: string
  readonly #element: Codec<any>
  #at = 0

  constructor(codec: string, text: string, element: Codec<any>) {
    this.#codec = codec
    this.#text = text
    this.#element = element
  }

  one(): Range<unknown> {
    if (this.#text === "empty") return { empty: true }
    const range = this.#range()
    if (this.#at !== this.#text.length) this.#bad()
    return range
  }

  many(): BoundedRange<unknown>[] {
    const ranges: BoundedRange<unknown>[] = []
    this.#take("{")
    if (this.#text[this.#at] !== "}") {
      ranges.push(this.#range())
      while (this.#text[this.#at] === ",") {
        this.#at++
        ranges.push(this.#range())
      }
    }
    this.#take("}")
    if (this.#at !== this.#text.length) this.#bad()
    return ranges
  }

  #bad(): never {
    throw fail(this.#codec, "the driver returned text that is not a range")
  }

  #take(characters: string): string {
    const c = this.#text[this.#at]
    if (c === undefined || !characters.includes(c)) return this.#bad()
    this.#at++
    return c
  }

  #range(): BoundedRange<unknown> {
    const open = this.#take("[(")
    const from = this.#end()
    this.#take(",")
    const to = this.#end()
    return { from, to, bounds: `${open}${this.#take(")]")}` as RangeBounds }
  }

  #end(): unknown {
    const text = this.#text
    let value = ""
    let quoted = false
    let inside = false
    for (; this.#at < text.length; this.#at++) {
      const c = text[this.#at]!
      if (c === "\\") value += text[++this.#at] ?? this.#bad()
      else if (c !== '"') {
        if (!inside && ",)]".includes(c)) break
        value += c
      } else if (inside && text[this.#at + 1] === '"') {
        value += '"'
        this.#at++
      } else {
        inside = !inside
        quoted = true
      }
    }
    return value === "" && !quoted ? null : this.#element.decode(value, "pg")
  }
}

const elements = new WeakMap<object, Codec<any>>()

/** The codec of one end of a range or multirange. @internal */
export function rangeElementCodec(codec: Codec): Codec | undefined {
  return elements.get(codec)
}

/** @internal */
export function rangeCodec(subtype: Subtype): Codec<any> {
  const name = `${subtype}range`
  const element = elementOf(subtype).codec
  const codec: Codec<any> = {
    name,
    encode: (value) => printRange(value, element),
    decode(value) {
      if (typeof value !== "string") throw fail(name, `the driver returned a ${typeof value}`)
      return new RangeReader(name, value, element).one()
    },
  }
  elements.set(codec, element)
  return codec
}

/** @internal */
export function multirangeCodec(subtype: Subtype): Codec<any> {
  const name = `${subtype}multirange`
  const element = elementOf(subtype).codec
  const codec: Codec<any> = {
    name,
    encode(value) {
      if (!Array.isArray(value)) throw refuse(TAKES_RANGES)
      const ranges = value.map((range) => printRange(range, element))
      if (ranges.includes("empty")) throw refuse(TAKES_RANGES)
      return `{${ranges.join(",")}}`
    },
    decode(value) {
      if (typeof value !== "string") throw fail(name, `the driver returned a ${typeof value}`)
      return new RangeReader(name, value, element).many()
    },
  }
  elements.set(codec, element)
  return codec
}

/** @internal */
export type RangeMode = { readonly mode: "string" | "object" } | undefined

/** @internal */
export function rangeColumn(subtype: Subtype, options: RangeMode): NullableColumn<any, any, any> {
  return new ColumnBuilder(
    `${subtype}range`,
    options?.mode === "object" ? { codec: rangeCodec(subtype) } : {},
  )
}

/** @internal */
export function multirangeColumn(
  subtype: Subtype,
  options: RangeMode,
): NullableColumn<any, any, any> {
  return new ColumnBuilder(
    `${subtype}multirange`,
    options?.mode === "object" ? { codec: multirangeCodec(subtype) } : {},
  )
}
