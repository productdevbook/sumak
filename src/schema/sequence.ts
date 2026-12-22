import { InvalidSchemaError } from "../errors.ts"
import { quote } from "../utils/quote.ts"

export type SequenceType = "smallint" | "integer" | "bigint"

export interface SequenceOptions {
  readonly start?: number
  readonly increment?: number
  readonly minValue?: number
  readonly maxValue?: number
  readonly cache?: number
  readonly cycle?: boolean
  readonly as?: SequenceType
  /** The column that owns the sequence, `"<table key>.<column key>"`: dropping the column drops it. */
  readonly ownedBy?: string
}

export interface SequenceDef extends SequenceOptions {
  readonly __brand: "sumak.sequence"
}

const OPTION_KEYS: ReadonlySet<string> = new Set([
  "start",
  "increment",
  "minValue",
  "maxValue",
  "cache",
  "cycle",
  "as",
  "ownedBy",
])

const TYPE_RANGE: Readonly<Record<SequenceType, readonly [bigint, bigint]>> = {
  smallint: [-32768n, 32767n],
  integer: [-2147483648n, 2147483647n],
  bigint: [-9223372036854775808n, 9223372036854775807n],
}

/** A PostgreSQL sequence: `sequences: { invoiceNo: sequence({ start: 1000 }) }`. */
export function sequence(options: SequenceOptions = {}): SequenceDef {
  for (const key of Object.keys(options)) {
    if (!OPTION_KEYS.has(key)) {
      throw new InvalidSchemaError(
        `sequence(): unknown option ${quote(key)}; the options are ${[...OPTION_KEYS].join(", ")}`,
      )
    }
  }
  for (const key of ["start", "increment", "minValue", "maxValue", "cache"] as const) {
    const value = options[key]
    if (value !== undefined && !Number.isSafeInteger(value)) {
      throw new InvalidSchemaError(`sequence(): ${key} must be a safe integer`)
    }
  }
  if (options.increment === 0) throw new InvalidSchemaError("sequence(): increment must not be 0")
  if (options.cache !== undefined && options.cache < 1) {
    throw new InvalidSchemaError("sequence(): cache must be at least 1")
  }
  if (options.cycle !== undefined && typeof options.cycle !== "boolean") {
    throw new InvalidSchemaError("sequence(): cycle must be a boolean")
  }
  if (options.as !== undefined && !(options.as in TYPE_RANGE)) {
    throw new InvalidSchemaError('sequence(): as must be "smallint", "integer" or "bigint"')
  }
  if (options.ownedBy !== undefined) ownerOf(options.ownedBy)
  const resolved = resolveSequence(options)
  if (resolved.min > resolved.max) {
    throw new InvalidSchemaError("sequence(): minValue must not be greater than maxValue")
  }
  if (resolved.start < resolved.min || resolved.start > resolved.max) {
    throw new InvalidSchemaError("sequence(): start must lie between minValue and maxValue")
  }
  return Object.freeze({ ...options, __brand: "sumak.sequence" as const })
}

export function isSequenceDef(value: unknown): value is SequenceDef {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { __brand?: unknown }).__brand === "sumak.sequence"
  )
}

export function ownerOf(ownedBy: string): { table: string; column: string } {
  const dot = ownedBy.lastIndexOf(".")
  if (dot <= 0 || dot === ownedBy.length - 1) {
    throw new InvalidSchemaError(
      `sequence(): ownedBy "${ownedBy}" must be "<table>.<column>" (or "<namespace>.<table>.<column>")`,
    )
  }
  return { table: ownedBy.slice(0, dot), column: ownedBy.slice(dot + 1) }
}

export interface ResolvedSequence {
  readonly dataType: SequenceType
  readonly start: bigint
  readonly increment: bigint
  readonly min: bigint
  readonly max: bigint
  readonly cache: bigint
  readonly cycle: boolean
}

/** Every value is rounded through a double, as the plan's numbers are, so both sides of a comparison agree. */
const fix = (n: bigint | number): bigint => BigInt(Number(n))

/** The options PostgreSQL stores for a sequence: what the definition says, completed with the database's defaults. */
export function resolveSequence(options: SequenceOptions): ResolvedSequence {
  const dataType = options.as ?? "bigint"
  const [low, high] = TYPE_RANGE[dataType]
  const increment = BigInt(options.increment ?? 1)
  const up = increment > 0n
  const min = options.minValue === undefined ? (up ? 1n : low) : BigInt(options.minValue)
  const max = options.maxValue === undefined ? (up ? high : -1n) : BigInt(options.maxValue)
  const start = options.start === undefined ? (up ? min : max) : BigInt(options.start)
  return {
    dataType,
    start: fix(start),
    increment: fix(increment),
    min: fix(min),
    max: fix(max),
    cache: fix(options.cache ?? 1),
    cycle: options.cycle === true,
  }
}

export function sameSequence(a: SequenceOptions, b: SequenceOptions): boolean {
  const x = resolveSequence(a)
  const y = resolveSequence(b)
  return (
    x.dataType === y.dataType &&
    x.start === y.start &&
    x.increment === y.increment &&
    x.min === y.min &&
    x.max === y.max &&
    x.cache === y.cache &&
    x.cycle === y.cycle
  )
}
