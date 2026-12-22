import { InvalidSchemaError } from "../errors.ts"
import { vectorCodec } from "./codec.ts"
import { ColumnBuilder } from "./column.ts"
import type { NullableColumn } from "./column.ts"
import { multirangeColumn, rangeColumn } from "./range.ts"
import type { MultirangeFactory, RangeFactory, RangeMode } from "./range.ts"
import { spatialColumn } from "./spatial.ts"
import type { ShapeValue, SpatialShape, SpatialValue } from "./spatial.ts"

/** An IPv4 or IPv6 address with an optional netmask, read as the text PostgreSQL prints. */
export function inet(): NullableColumn<string> {
  return new ColumnBuilder("inet")
}

/** An IPv4 or IPv6 network, read as text such as `192.168.100.128/25`. */
export function cidr(): NullableColumn<string> {
  return new ColumnBuilder("cidr")
}

export function macaddr(): NullableColumn<string> {
  return new ColumnBuilder("macaddr")
}

/** A text search document, read and written as the text PostgreSQL prints. */
export function tsvector(): NullableColumn<string> {
  return new ColumnBuilder("tsvector")
}

/** Case-insensitive text; the database needs `CREATE EXTENSION citext`. */
export function citext(): NullableColumn<string> {
  return new ColumnBuilder("citext")
}

/**
 * A range of integers of 32 bits. A value is the text PostgreSQL prints, such as `[1,5)`; with
 * `{ mode: "object" }` it is a `Range`: `{ from, to, bounds }` or `{ empty: true }`.
 *
 * @example
 * ```ts
 * import { int4range } from "sumak/pg"
 *
 * const seats = int4range({ mode: "object" }).notNull()
 * ```
 */
export const int4range: RangeFactory<number> = (options?: RangeMode) => rangeColumn("int4", options)

/**
 * A range of integers of 64 bits, read as `bigint`. A value is the text PostgreSQL prints, such as
 * `[1,5)`; with `{ mode: "object" }` it is a `Range`: `{ from, to, bounds }` or `{ empty: true }`.
 *
 * @example
 * ```ts
 * import { int8range } from "sumak/pg"
 *
 * const ids = int8range({ mode: "object" }).notNull()
 * ```
 */
export const int8range: RangeFactory<bigint, bigint | number> = (options?: RangeMode) =>
  rangeColumn("int8", options)

/**
 * A range of decimals, read as strings. A value is the text PostgreSQL prints, such as `[1.5,2.5)`;
 * with `{ mode: "object" }` it is a `Range`: `{ from, to, bounds }` or `{ empty: true }`.
 *
 * @example
 * ```ts
 * import { numrange } from "sumak/pg"
 *
 * const price = numrange({ mode: "object" }).notNull()
 * ```
 */
export const numrange: RangeFactory<string, string | number> = (options?: RangeMode) =>
  rangeColumn("num", options)

/**
 * A range of timestamps without a time zone. A value is the text PostgreSQL prints, such as
 * `["2024-01-01 00:00:00",)`; with `{ mode: "object" }` it is a `Range`: `{ from, to, bounds }` or
 * `{ empty: true }`.
 *
 * @example
 * ```ts
 * import { tsrange } from "sumak/pg"
 *
 * const shift = tsrange({ mode: "object" }).notNull()
 * ```
 */
export const tsrange: RangeFactory<Date, Date | string> = (options?: RangeMode) =>
  rangeColumn("ts", options)

/**
 * A range of moments in time. A value is the text PostgreSQL prints, such as
 * `["2024-01-01 00:00:00+00",)`; with `{ mode: "object" }` it is a `Range`: `{ from, to, bounds }`
 * or `{ empty: true }`.
 *
 * @example
 * ```ts
 * import { tstzrange } from "sumak/pg"
 *
 * const during = tstzrange({ mode: "object" }).notNull()
 * ```
 */
export const tstzrange: RangeFactory<Date, Date | string> = (options?: RangeMode) =>
  rangeColumn("tstz", options)

/**
 * A range of days as `YYYY-MM-DD`. A value is the text PostgreSQL prints, such as
 * `[2024-01-01,2024-02-01)`; with `{ mode: "object" }` it is a `Range`: `{ from, to, bounds }` or
 * `{ empty: true }`.
 *
 * @example
 * ```ts
 * import { daterange } from "sumak/pg"
 *
 * const stay = daterange({ mode: "object" }).notNull()
 * ```
 */
export const daterange: RangeFactory<string, string | Date> = (options?: RangeMode) =>
  rangeColumn("date", options)

/**
 * A list of ranges of integers of 32 bits that do not touch, as text or, with
 * `{ mode: "object" }`, as an array of `{ from, to, bounds }`; the empty multirange is `[]`.
 *
 * @example
 * ```ts
 * import { int4multirange } from "sumak/pg"
 *
 * const seats = int4multirange({ mode: "object" }).notNull()
 * ```
 */
export const int4multirange: MultirangeFactory<number> = (options?: RangeMode) =>
  multirangeColumn("int4", options)

/**
 * A list of ranges of integers of 64 bits that do not touch, as text or, with
 * `{ mode: "object" }`, as an array of `{ from, to, bounds }`; the empty multirange is `[]`.
 *
 * @example
 * ```ts
 * import { int8multirange } from "sumak/pg"
 *
 * const ids = int8multirange({ mode: "object" }).notNull()
 * ```
 */
export const int8multirange: MultirangeFactory<bigint, bigint | number> = (options?: RangeMode) =>
  multirangeColumn("int8", options)

/**
 * A list of ranges of decimals that do not touch, as text or, with
 * `{ mode: "object" }`, as an array of `{ from, to, bounds }`; the empty multirange is `[]`.
 *
 * @example
 * ```ts
 * import { nummultirange } from "sumak/pg"
 *
 * const price = nummultirange({ mode: "object" }).notNull()
 * ```
 */
export const nummultirange: MultirangeFactory<string, string | number> = (options?: RangeMode) =>
  multirangeColumn("num", options)

/**
 * A list of ranges of timestamps without a time zone that do not touch, as text or, with
 * `{ mode: "object" }`, as an array of `{ from, to, bounds }`; the empty multirange is `[]`.
 *
 * @example
 * ```ts
 * import { tsmultirange } from "sumak/pg"
 *
 * const shift = tsmultirange({ mode: "object" }).notNull()
 * ```
 */
export const tsmultirange: MultirangeFactory<Date, Date | string> = (options?: RangeMode) =>
  multirangeColumn("ts", options)

/**
 * A list of ranges of moments in time that do not touch, as text or, with
 * `{ mode: "object" }`, as an array of `{ from, to, bounds }`; the empty multirange is `[]`.
 *
 * @example
 * ```ts
 * import { tstzmultirange } from "sumak/pg"
 *
 * const during = tstzmultirange({ mode: "object" }).notNull()
 * ```
 */
export const tstzmultirange: MultirangeFactory<Date, Date | string> = (options?: RangeMode) =>
  multirangeColumn("tstz", options)

/**
 * A list of ranges of days as `YYYY-MM-DD` that do not touch, as text or, with
 * `{ mode: "object" }`, as an array of `{ from, to, bounds }`; the empty multirange is `[]`.
 *
 * @example
 * ```ts
 * import { datemultirange } from "sumak/pg"
 *
 * const stay = datemultirange({ mode: "object" }).notNull()
 * ```
 */
export const datemultirange: MultirangeFactory<string, string | Date> = (options?: RangeMode) =>
  multirangeColumn("date", options)

/**
 * A PostGIS shape on a plane; the database needs `CREATE EXTENSION postgis`. With a shape and an
 * SRID a value is a GeoJSON object, and distances are in the unit of the SRID. An SRID of 0 is the
 * unknown one. Without arguments the column takes every shape and a value is the hexadecimal text
 * PostgreSQL prints.
 *
 * @example
 * ```ts
 * import { geometry } from "sumak/pg"
 *
 * const outline = geometry("Polygon", 3857).notNull()
 * ```
 */
export function geometry(): NullableColumn<string>
export function geometry<S extends SpatialShape, R extends number>(
  shape: S,
  srid: R,
): NullableColumn<SpatialValue<ShapeValue<S>, "geometry", R>>
export function geometry(shape?: SpatialShape, srid?: number): NullableColumn<any, any, any> {
  return spatialColumn("geometry", shape, srid)
}

/**
 * A PostGIS shape on the globe; the database needs `CREATE EXTENSION postgis`. A value is a GeoJSON
 * object with longitude first, and distances are in meters. The SRID is 4326 when it is left out.
 * Without arguments a value is the hexadecimal text PostgreSQL prints.
 *
 * @example
 * ```ts
 * import { geography } from "sumak/pg"
 *
 * const location = geography("Point", 4326).notNull()
 * ```
 */
export function geography(): NullableColumn<string>
export function geography<S extends SpatialShape, R extends number = 4326>(
  shape: S,
  srid?: R,
): NullableColumn<SpatialValue<ShapeValue<S>, "geography", R>>
export function geography(shape?: SpatialShape, srid = 4326): NullableColumn<any, any, any> {
  return spatialColumn("geography", shape, srid)
}

/** A pgvector column of `size` numbers, `number[]` in the application; the database needs `CREATE EXTENSION vector`. */
export function vector(size: number): NullableColumn<number[]> {
  if (!Number.isInteger(size) || size < 1 || size > 16000) {
    throw new InvalidSchemaError("vector(): the size must be an integer from 1 to 16000")
  }
  return new ColumnBuilder(`vector(${size})`, { codec: vectorCodec(size) })
}
