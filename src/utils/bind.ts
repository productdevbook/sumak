import { SumakError, UnsupportedDialectFeatureError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"

/** A value that was handed over on purpose: `sql.json()`, `sql.array()` or a write to a JSON column. */
export class Bound {
  readonly kind: "json" | "array"
  readonly value: unknown

  constructor(kind: "json" | "array", value: unknown) {
    this.kind = kind
    this.value = value
    Object.freeze(this)
  }
}

export function unwrapBound(value: unknown): unknown {
  return value instanceof Bound ? value.value : value
}

function isQuery(value: object): boolean {
  return typeof (value as { build?: unknown }).build === "function" && !("node" in value)
}

function unsupported(value: unknown, position: number): SumakError {
  if (typeof value === "number") {
    return new SumakError(
      `parameter ${position} has unsupported value ${value}; numbers must be finite`,
    )
  }
  if (value instanceof Date) {
    return new SumakError(`parameter ${position} has unsupported value Invalid Date`)
  }
  if (typeof value === "object" && value !== null) {
    if (isQuery(value)) {
      return new SumakError(
        `parameter ${position} is a query, not a value; pass a subquery through scalar()`,
      )
    }
    return new SumakError(
      `parameter ${position} has unsupported type object; a json column takes objects through the schema, otherwise use sql.json()`,
    )
  }
  return new SumakError(`parameter ${position} has unsupported type ${typeof value}`)
}

function scalar(value: unknown, position: number): unknown {
  if (value === null) return null
  switch (typeof value) {
    case "string":
    case "boolean":
      return value
    case "number":
      if (Number.isFinite(value)) return value
      throw unsupported(value, position)
    case "bigint":
      return value.toString()
    case "object":
      if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) throw unsupported(value, position)
        return value
      }
      if (value instanceof Uint8Array) return value
      throw unsupported(value, position)
    default:
      throw unsupported(value, position)
  }
}

function elements(values: readonly unknown[], position: number): unknown[] {
  return values.map((v) => (Array.isArray(v) ? elements(v, position) : scalar(v, position)))
}

/**
 * The value a driver receives for one parameter. Only plain values pass: a driver may read an
 * object or an array as SQL (mysql2 spreads them into the statement text), so anything else
 * refuses here.
 */
export function bindParam(value: unknown, position: number, dialect: SQLDialect): unknown {
  if (value instanceof Bound) {
    if (value.kind === "json") {
      const text = JSON.stringify(value.value)
      if (text === undefined) {
        throw new SumakError(`parameter ${position}: sql.json() needs a value JSON can hold`)
      }
      return text
    }
    if (dialect !== "pg" || !Array.isArray(value.value)) {
      if (!Array.isArray(value.value)) {
        throw new SumakError(`parameter ${position}: sql.array() takes an array`)
      }
      throw new UnsupportedDialectFeatureError(dialect, "an array parameter")
    }
    return elements(value.value, position)
  }
  return scalar(value, position)
}
