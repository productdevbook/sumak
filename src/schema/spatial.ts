import { InvalidSchemaError } from "../errors.ts"
import { fail, refuse } from "./codec.ts"
import type { Codec } from "./codec.ts"
import { ColumnBuilder } from "./column.ts"
import type { NullableColumn } from "./column.ts"

/**
 * Longitude and latitude for SRID 4326, in that order; x and y for every other one.
 *
 * @example
 * ```ts
 * import type { Position } from "sumak/pg"
 *
 * const istanbul: Position = [29, 41]
 * ```
 */
export type Position = readonly [x: number, y: number]

/**
 * A position with a height.
 *
 * @example
 * ```ts
 * import type { PositionZ } from "sumak/pg"
 *
 * const summit: PositionZ = [86.925, 27.988, 8849]
 * ```
 */
export type PositionZ = readonly [x: number, y: number, z: number]

interface Coordinates<P> {
  readonly Point: P
  readonly LineString: readonly P[]
  readonly Polygon: readonly (readonly P[])[]
  readonly MultiPoint: readonly P[]
  readonly MultiLineString: readonly (readonly P[])[]
  readonly MultiPolygon: readonly (readonly (readonly P[])[])[]
}

type SimpleName = keyof Coordinates<Position>

type Simple<T extends SimpleName, P> = {
  readonly type: T
  readonly coordinates: Coordinates<P>[T]
}

/**
 * Several GeoJSON geometries in one value.
 *
 * @example
 * ```ts
 * import type { GeoJsonCollection } from "sumak/pg"
 *
 * const nothing: GeoJsonCollection = { type: "GeometryCollection", geometries: [] }
 * ```
 */
export interface GeoJsonCollection<P = Position | PositionZ> {
  readonly type: "GeometryCollection"
  readonly geometries: readonly GeoJson<P>[]
}

/**
 * A GeoJSON geometry object: what a typed `geometry()` or `geography()` column reads and writes.
 *
 * @example
 * ```ts
 * import type { GeoJson } from "sumak/pg"
 *
 * const route: GeoJson = { type: "LineString", coordinates: [[29, 41], [28.9, 41.1]] }
 * ```
 */
export type GeoJson<P = Position | PositionZ> =
  | { [T in SimpleName]: Simple<T, P> }[SimpleName]
  | GeoJsonCollection<P>

/**
 * `geometry` is measured on a plane, `geography` on the globe in meters.
 *
 * @example
 * ```ts
 * import type { SpatialKind } from "sumak/pg"
 *
 * const kind: SpatialKind = "geography"
 * ```
 */
export type SpatialKind = "geometry" | "geography"

type FlatShape = SimpleName | "GeometryCollection" | "Geometry"

/**
 * What a spatial column holds. `Geometry` is any shape, and a `Z` at the end adds a height.
 *
 * @example
 * ```ts
 * import type { SpatialShape } from "sumak/pg"
 *
 * const shape: SpatialShape = "PointZ"
 * ```
 */
export type SpatialShape = FlatShape | `${FlatShape}Z`

type Shaped<S extends string, P> = S extends "Geometry"
  ? GeoJson<P>
  : S extends "GeometryCollection"
    ? GeoJsonCollection<P>
    : S extends SimpleName
      ? Simple<S, P>
      : never

/**
 * The GeoJSON object of a shape.
 *
 * @example
 * ```ts
 * import type { ShapeValue } from "sumak/pg"
 *
 * const place: ShapeValue<"Point"> = { type: "Point", coordinates: [29, 41] }
 * ```
 */
export type ShapeValue<S extends SpatialShape> = S extends `${infer Flat}Z`
  ? Shaped<Flat, PositionZ>
  : Shaped<S, Position>

declare const spatialTag: unique symbol

/**
 * Marks a value with where it is measured. Never present at run time.
 *
 * @example
 * ```ts
 * import type { SpatialTag } from "sumak/pg"
 *
 * type OnTheGlobe = SpatialTag<"geography", 4326>
 * ```
 */
export interface SpatialTag<K extends SpatialKind = SpatialKind, S extends number = number> {
  readonly [spatialTag]?: { readonly kind: K; readonly srid: S }
}

/**
 * A GeoJSON object of a spatial column. A plain object is one too; a value read from a column of
 * another kind or SRID is a type error.
 *
 * @example
 * ```ts
 * import { point } from "sumak/pg"
 * import type { GeoJson, SpatialValue } from "sumak/pg"
 *
 * const place: SpatialValue<GeoJson, "geography", 4326> = point(29, 41)
 * ```
 */
export type SpatialValue<G, K extends SpatialKind, S extends number> = G & SpatialTag<K, S>

const DEPTHS: Readonly<Record<SimpleName, number>> = {
  Point: 0,
  LineString: 1,
  MultiPoint: 1,
  Polygon: 2,
  MultiLineString: 2,
  MultiPolygon: 3,
}

const isSimple = (type: unknown): type is SimpleName =>
  typeof type === "string" && Object.hasOwn(DEPTHS, type)

/** The numbers of the well-known binary format, from 1. */
const WKB_TYPES = [
  "Point",
  "LineString",
  "Polygon",
  "MultiPoint",
  "MultiLineString",
  "MultiPolygon",
  "GeometryCollection",
] as const

interface Expected {
  readonly kind: SpatialKind
  readonly srid: number
  /** `Geometry` for any shape. */
  readonly shape: string
  /** The numbers of a position; `undefined` for 2 or 3. */
  readonly size: 2 | 3 | undefined
}

/** Writes a GeoJSON object as the well-known text of PostGIS. */
class WktWriter {
  readonly #expected: Expected
  #size: number | undefined

  constructor(expected: Expected) {
    this.#expected = expected
    this.#size = expected.size
  }

  write(value: unknown): string {
    const { shape, srid } = this.#expected
    if (shape !== "Geometry" && (value as { type?: unknown } | null)?.type !== shape) {
      throw refuse(`takes a GeoJSON object of the type ${shape}`)
    }
    return `SRID=${srid};${this.#geometry(value)}`
  }

  #geometry(value: unknown): string {
    if (typeof value !== "object" || value === null) throw refuse("takes a GeoJSON geometry object")
    const { type, coordinates, geometries } = value as Record<string, unknown>
    let body: string
    if (type === "GeometryCollection") {
      if (!Array.isArray(geometries)) throw refuse("takes a GeometryCollection with geometries")
      body =
        geometries.length === 0
          ? "EMPTY"
          : `(${geometries.map((geometry) => this.#geometry(geometry)).join(",")})`
    } else if (isSimple(type)) {
      if (type === "Point") body = `(${this.#position(coordinates)})`
      else if (Array.isArray(coordinates) && coordinates.length === 0) body = "EMPTY"
      else body = this.#nested(coordinates, DEPTHS[type])
    } else throw refuse("takes a GeoJSON geometry object")
    return `${type.toUpperCase()}${this.#size === 3 ? " Z" : ""}${body === "EMPTY" ? " " : ""}${body}`
  }

  #nested(coordinates: unknown, depth: number): string {
    if (depth === 0) return this.#position(coordinates)
    if (!Array.isArray(coordinates) || coordinates.length === 0) {
      throw refuse("takes a GeoJSON object whose coordinates have the depth of its type")
    }
    return `(${coordinates.map((item) => this.#nested(item, depth - 1)).join(",")})`
  }

  #position(value: unknown): string {
    const size = this.#size ?? (Array.isArray(value) ? value.length : undefined)
    if (
      !Array.isArray(value) ||
      (size !== 2 && size !== 3) ||
      value.length !== size ||
      !value.every((n) => typeof n === "number" && Number.isFinite(n))
    ) {
      const { size: wanted } = this.#expected
      throw refuse(`takes positions of ${wanted ?? "2 or 3, but always as many,"} finite numbers`)
    }
    this.#size = size
    if (this.#expected.kind === "geography") {
      const [x, y] = value as number[]
      // PostGIS moves such a position onto the globe instead of refusing it.
      if (Math.abs(x!) > 180 || Math.abs(y!) > 90) {
        throw refuse("takes a longitude from -180 to 180 and then a latitude from -90 to 90")
      }
    }
    return value.join(" ")
  }
}

/** Reads the hexadecimal binary form PostGIS prints a value in. */
class EwkbReader {
  readonly #codec: string
  readonly #expected: Expected
  readonly #view: DataView
  #at = 0

  constructor(codec: string, expected: Expected, hex: string) {
    this.#codec = codec
    this.#expected = expected
    if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) {
      throw fail(codec, "the driver returned text that is not a PostGIS value")
    }
    const bytes = new Uint8Array(hex.length / 2)
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    }
    this.#view = new DataView(bytes.buffer)
  }

  read(): GeoJson {
    let value: GeoJson
    try {
      value = this.#geometry(true)
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
      throw fail(this.#codec, "the value ends too early")
    }
    if (this.#at !== this.#view.byteLength) throw fail(this.#codec, "the value has bytes left over")
    return value
  }

  #geometry(outermost: boolean): GeoJson {
    const little = this.#view.getUint8(this.#at++) === 1
    const count = (): number => {
      const n = this.#view.getUint32(this.#at, little)
      this.#at += 4
      return n
    }
    const list = <T>(item: () => T): T[] => {
      const items: T[] = []
      for (let left = count(); left > 0; left--) items.push(item())
      return items
    }
    const flags = count()
    if ((flags & 0x40000000) !== 0) {
      throw fail(this.#codec, "GeoJSON has no place for a measure (M)")
    }
    const size = (flags & 0x80000000) === 0 ? 2 : 3
    const srid = (flags & 0x20000000) === 0 ? 0 : count()
    if (outermost && srid !== this.#expected.srid) {
      throw fail(this.#codec, `the value has the SRID ${srid}`)
    }
    if (this.#expected.size !== undefined && size !== this.#expected.size) {
      throw fail(this.#codec, `the value has ${size} numbers in a position`)
    }
    const position = (): number[] => {
      const numbers: number[] = []
      for (let i = 0; i < size; i++) {
        numbers.push(this.#view.getFloat64(this.#at, little))
        this.#at += 8
      }
      if (numbers.some(Number.isNaN)) {
        throw fail(this.#codec, "an empty point has no position in GeoJSON")
      }
      return numbers
    }
    const type = WKB_TYPES[(flags & 0x1fffffff) - 1]
    const parts = () =>
      list(() => this.#geometry(false) as { readonly coordinates?: unknown }).map(
        (part) => part.coordinates,
      )
    switch (type) {
      case "Point":
        return { type, coordinates: position() } as unknown as GeoJson
      case "LineString":
        return { type, coordinates: list(position) } as unknown as GeoJson
      case "Polygon":
        return { type, coordinates: list(() => list(position)) } as unknown as GeoJson
      case "MultiPoint":
      case "MultiLineString":
      case "MultiPolygon":
        return { type, coordinates: parts() } as unknown as GeoJson
      case "GeometryCollection":
        return { type, geometries: list(() => this.#geometry(false)) }
      default:
        throw fail(this.#codec, "GeoJSON has no such shape; use customType")
    }
  }
}

/** The codec of a spatial column, which also says where its values are measured. @internal */
export interface SpatialCodec extends Codec<any> {
  readonly kind: SpatialKind
  readonly srid: number
}

/** @internal */
export function spatialCodec(
  kind: SpatialKind,
  srid: number,
  shape: SpatialShape | undefined = undefined,
): SpatialCodec {
  const name = spatialType(kind, shape ?? "Geometry", srid)
  const tall = shape?.endsWith("Z") === true
  const expected: Expected = {
    kind,
    srid,
    shape: shape === undefined ? "Geometry" : tall ? shape.slice(0, -1) : shape,
    size: shape === undefined ? undefined : tall ? 3 : 2,
  }
  return {
    name,
    kind,
    srid,
    encode: (value) => new WktWriter(expected).write(value),
    decode(value) {
      if (typeof value !== "string") throw fail(name, `the driver returned a ${typeof value}`)
      return new EwkbReader(name, expected, value).read()
    },
  }
}

/** The type as `format_type` prints it, so a live column is compared with it as it is. */
function spatialType(kind: SpatialKind, shape: SpatialShape, srid: number): string {
  if (srid !== 0) return `${kind}(${shape},${srid})`
  return shape === "Geometry" ? kind : `${kind}(${shape})`
}

/** @internal */
export function isSpatialShape(shape: unknown): shape is SpatialShape {
  if (typeof shape !== "string") return false
  const flat = shape.replace(/Z$/, "")
  return isSimple(flat) || flat === "GeometryCollection" || flat === "Geometry"
}

/** @internal */
export function spatialColumn(
  kind: SpatialKind,
  shape: SpatialShape | undefined,
  srid: number | undefined,
): NullableColumn<any, any, any> {
  if (shape === undefined) return new ColumnBuilder(kind)
  if (!isSpatialShape(shape)) {
    throw new InvalidSchemaError(
      `${kind}(): the shape is Point, LineString, Polygon, MultiPoint, MultiLineString, ` +
        "MultiPolygon, GeometryCollection or Geometry, with a Z at the end for a height",
    )
  }
  const lowest = kind === "geography" ? 1 : 0
  if (srid === undefined || !Number.isInteger(srid) || srid < lowest || srid > 999999) {
    throw new InvalidSchemaError(`${kind}(): the SRID must be an integer from ${lowest} to 999999`)
  }
  return new ColumnBuilder(spatialType(kind, shape, srid), {
    codec: spatialCodec(kind, srid, shape),
  })
}

/**
 * A GeoJSON point: x and y, which are longitude and latitude in SRID 4326, and a height.
 *
 * @example
 * ```ts
 * import { point } from "sumak/pg"
 *
 * const istanbul = point(29, 41) // { type: "Point", coordinates: [29, 41] }
 * ```
 */
export function point(x: number, y: number): ShapeValue<"Point">
export function point(x: number, y: number, z: number): ShapeValue<"PointZ">
export function point(x: number, y: number, z?: number): ShapeValue<"Point" | "PointZ"> {
  return { type: "Point", coordinates: z === undefined ? [x, y] : [x, y, z] } as ShapeValue<
    "Point" | "PointZ"
  >
}
