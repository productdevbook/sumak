import { InvalidSchemaError } from "../errors.ts"
import { vectorCodec } from "./codec.ts"
import { ColumnBuilder } from "./column.ts"
import type { NullableColumn } from "./column.ts"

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

/** A range as its text form, such as `[1,5)`. */
export function int4range(): NullableColumn<string> {
  return new ColumnBuilder("int4range")
}

export function int8range(): NullableColumn<string> {
  return new ColumnBuilder("int8range")
}

export function numrange(): NullableColumn<string> {
  return new ColumnBuilder("numrange")
}

export function tsrange(): NullableColumn<string> {
  return new ColumnBuilder("tsrange")
}

export function tstzrange(): NullableColumn<string> {
  return new ColumnBuilder("tstzrange")
}

export function daterange(): NullableColumn<string> {
  return new ColumnBuilder("daterange")
}

/** A PostGIS geometry as the hex text PostgreSQL prints; the database needs `CREATE EXTENSION postgis`. */
export function geometry(): NullableColumn<string> {
  return new ColumnBuilder("geometry")
}

/** A pgvector column of `size` numbers, `number[]` in the application; the database needs `CREATE EXTENSION vector`. */
export function vector(size: number): NullableColumn<number[]> {
  if (!Number.isInteger(size) || size < 1 || size > 16000) {
    throw new InvalidSchemaError("vector(): the size must be an integer from 1 to 16000")
  }
  return new ColumnBuilder(`vector(${size})`, { codec: vectorCodec(size) })
}
