import { InvalidSchemaError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import { numericCodec, timestampCodec } from "./codec.ts"
import { ColumnBuilder } from "./column.ts"
import type { NullableColumn } from "./column.ts"

function only(dialect: SQLDialect, type: string, codec?: ColumnBuilder<any>["_def"]["codec"]) {
  return new ColumnBuilder(type, {
    dialectTypes: { [dialect]: type },
    ...(codec === undefined ? {} : { codec }),
  })
}

function integerIn(name: string, value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new InvalidSchemaError(`${name}: must be an integer from ${min} to ${max}`)
  }
  return value
}

/** A MySQL `TINYINT`: -128 to 127, or 0 to 255 with `unsigned`. */
export function tinyint(options?: { unsigned?: boolean }): NullableColumn<number> {
  return only("mysql", options?.unsigned ? "tinyint unsigned" : "tinyint") as any
}

/** A MySQL `MEDIUMINT`: -8388608 to 8388607, or 0 to 16777215 with `unsigned`. */
export function mediumint(options?: { unsigned?: boolean }): NullableColumn<number> {
  return only("mysql", options?.unsigned ? "mediumint unsigned" : "mediumint") as any
}

/**
 * An exact decimal, `DECIMAL(precision,scale)`, read as a `string` that keeps every digit.
 * MySQL allows a precision up to 65 and a scale up to 30.
 */
export function decimal(
  precision: number,
  scale = 0,
): NullableColumn<string, string | number, string | number> {
  integerIn("decimal(): precision", precision, 1, 65)
  integerIn("decimal(): scale", scale, 0, Math.min(30, precision))
  return new ColumnBuilder(`decimal(${precision},${scale})`, { codec: numericCodec(scale) }) as any
}

/** A MySQL `YEAR`, 1901 to 2155, read as a number. */
export function year(): NullableColumn<number> {
  return only("mysql", "year") as any
}

/** A SQLite `BLOB`, read as a `Uint8Array`; `BLOB` is also what a STRICT table allows for bytes. */
export function blob(): NullableColumn<Uint8Array> {
  return only("sqlite", "blob") as any
}

/** A SQL Server `NVARCHAR(n)` with `n` from 1 to 4000, or `NVARCHAR(max)`. */
export function nvarchar(length: number | "max"): NullableColumn<string> {
  const size = length === "max" ? "max" : integerIn("nvarchar(): length", length, 1, 4000)
  return only("mssql", `nvarchar(${size})`) as any
}

/** A SQL Server `DATETIME2(precision)`, precision 0 to 7 fractional digits, read as a `Date`. */
export function datetime2(precision = 7): NullableColumn<Date, Date | string, Date | string> {
  integerIn("datetime2(): precision", precision, 0, 7)
  return only("mssql", `datetime2(${precision})`, timestampCodec) as any
}

/** A SQL Server `MONEY`, read as a `string` with four decimals; the driver hands back a double, exact to 15 digits. */
export function money(): NullableColumn<string, string | number, string | number> {
  return only("mssql", "money", numericCodec(4)) as any
}
