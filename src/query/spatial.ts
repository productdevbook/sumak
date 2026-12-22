import type { CallRules, KnownArgument, ParamNode } from "../ast/nodes.ts"
import type { PlaceholderMarker } from "../builder/compiled.ts"
import { InvalidExpressionError } from "../errors.ts"
import { booleanResultCodec, jsonCodec, jsonResultCodec, numberCodec } from "../schema/codec.ts"
import type { Codec } from "../schema/codec.ts"
import { spatialCodec } from "../schema/spatial.ts"
import type {
  GeoJson,
  SpatialCodec,
  SpatialKind,
  SpatialTag,
  SpatialValue,
} from "../schema/spatial.ts"
import { nonNegativeInteger } from "../utils/integer.ts"
import { Expression } from "./expression.ts"
import type { ExpressionLike } from "./expression.ts"
import type { Maybe, Of } from "./functions.ts"
import { openOperand, ruleCall, typedOperand } from "./rule-call.ts"

/**
 * A GeoJSON object, or a spatial column or expression.
 *
 * @example
 * ```ts
 * import type { SpatialArg } from "sumak/pg"
 *
 * const here: SpatialArg = { type: "Point", coordinates: [29, 41] }
 * ```
 */
export type SpatialArg<K extends SpatialKind = SpatialKind, S extends number = number> =
  | SpatialValue<GeoJson, K, S>
  | ExpressionLike<SpatialTag<K, S> | null>
  | PlaceholderMarker

/**
 * What goes next to `A`: the same kind of value with the same SRID.
 *
 * @example
 * ```ts
 * import type { SpatialArg, SpatialLike } from "sumak/pg"
 *
 * const other: SpatialLike<SpatialArg<"geography", 4326>> = { type: "Point", coordinates: [29, 41] }
 * ```
 */
export type SpatialLike<A, Only extends SpatialKind = SpatialKind> =
  NonNullable<Of<A>> extends SpatialTag<infer K extends SpatialKind, infer S extends number>
    ? SpatialArg<K & Only, S>
    : SpatialArg<Only>

/**
 * A spatial column, or an expression that makes a shape.
 *
 * @example
 * ```ts
 * import type { SpatialExpression } from "sumak/pg"
 *
 * const isShape = (value: SpatialExpression) => value.node
 * ```
 */
export type SpatialExpression = ExpressionLike<SpatialTag | null>

/** A value is measured where the column next to it is. */
function bindSpatial(param: ParamNode, like: KnownArgument | undefined): ParamNode {
  const known = like?.codec as Partial<SpatialCodec> | undefined
  if (known?.kind === undefined || known.srid === undefined) {
    throw new InvalidExpressionError(
      "A GeoJSON value takes its SRID from the column it is used with, and no argument of this " +
        'function is one. Declare the column as geometry("Point", 4326) or geography("Point", 4326).',
    )
  }
  return Object.freeze({
    ...param,
    castType: known.kind,
    codec: spatialCodec(known.kind, known.srid),
  })
}

function spatialCall<R>(
  name: string,
  args: readonly unknown[],
  rules: Pick<CallRules, "result" | "operator" | "castTo">,
): Expression<R> {
  return ruleCall(name, args.map(openOperand), {
    feature: "SPATIAL_FUNCTIONS",
    bind: bindSpatial,
    ...rules,
  })
}

const tested = <R>(name: string, args: readonly unknown[], operator?: string): Expression<R> =>
  spatialCall(name, args, {
    result: booleanResultCodec,
    ...(operator === undefined ? {} : { operator }),
  })

const measured = <R>(name: string, args: readonly unknown[], operator?: string): Expression<R> =>
  spatialCall(name, args, { result: numberCodec, ...(operator === undefined ? {} : { operator }) })

/**
 * True when the two are at most `distance` apart: meters for a `geography` column, the unit of the
 * SRID for a `geometry` column. A GiST index on the column serves it.
 *
 * @example
 * ```ts
 * import { point, stDWithin } from "sumak/pg"
 *
 * db.selectFrom("shops").select("id").where(({ shops }) => stDWithin(shops.location, point(29, 41), 500)).toSQL()
 * // SELECT "id" FROM "shops" WHERE ST_DWithin("location", $1::geography, $2::float8)
 * ```
 */
export function stDWithin<A extends SpatialArg, B extends SpatialLike<A>>(
  a: A,
  b: B,
  distance: number | ExpressionLike<number> | PlaceholderMarker,
): Expression<Maybe<A | B, boolean>> {
  return tested("ST_DWithin", [a, b, new Expression(typedOperand(distance, "float8"))])
}

/**
 * How far the two are apart: meters for a `geography` column, the unit of the SRID for a `geometry`
 * column. Null when one of them is null or empty. To filter by a distance use `stDWithin`, which an
 * index serves.
 *
 * @example
 * ```ts
 * import { point, stDistance } from "sumak/pg"
 *
 * db.selectFrom("shops").select(({ shops }) => ({ x: stDistance(shops.location, point(29, 41)) })).toSQL()
 * // SELECT ST_Distance("location", $1::geography) AS "x" FROM "shops"
 * ```
 */
export function stDistance<A extends SpatialArg, B extends SpatialLike<A>>(
  a: A,
  b: B,
): Expression<number | null> {
  return measured("ST_Distance", [a, b])
}

/**
 * The distance as an operator (`<->`): a GiST index serves an ascending order by it, so it finds
 * the nearest rows. On a `geography` column it measures on a sphere, not on the spheroid
 * `stDistance` uses.
 *
 * @example
 * ```ts
 * import { point, stKnnDistance } from "sumak/pg"
 *
 * db.selectFrom("shops").select("id").orderBy(({ shops }) => stKnnDistance(shops.location, point(29, 41))).limit(5).toSQL()
 * // SELECT "id" FROM "shops" ORDER BY ("location" <-> $1::geography) ASC LIMIT $2
 * ```
 */
export function stKnnDistance<A extends SpatialArg, B extends SpatialLike<A>>(
  a: A,
  b: B,
): Expression<number | null> {
  return measured("st_knn_distance", [a, b], "<->")
}

/**
 * True when the two have a point in common. A GiST index on the column serves it.
 *
 * @example
 * ```ts
 * import { point, stIntersects } from "sumak/pg"
 *
 * db.selectFrom("shops").select("id").where(({ shops }) => stIntersects(shops.area, point(29, 41))).toSQL()
 * // SELECT "id" FROM "shops" WHERE ST_Intersects("area", $1::geometry)
 * ```
 */
export function stIntersects<A extends SpatialArg, B extends SpatialLike<A>>(
  a: A,
  b: B,
): Expression<Maybe<A | B, boolean>> {
  return tested("ST_Intersects", [a, b])
}

/**
 * True when `b` lies in `a` and not only on its boundary; `geometry` only. `stCovers` counts the
 * boundary and takes a `geography` too. A GiST index on the column serves it.
 *
 * @example
 * ```ts
 * import { point, stContains } from "sumak/pg"
 *
 * db.selectFrom("shops").select("id").where(({ shops }) => stContains(shops.area, point(29, 41))).toSQL()
 * // SELECT "id" FROM "shops" WHERE ST_Contains("area", $1::geometry)
 * ```
 */
export function stContains<A extends SpatialArg<"geometry">, B extends SpatialLike<A, "geometry">>(
  a: A,
  b: B,
): Expression<Maybe<A | B, boolean>> {
  return tested("ST_Contains", [a, b])
}

/**
 * True when no point of `b` lies outside `a`. A GiST index on the column serves it.
 *
 * @example
 * ```ts
 * import { point, stCovers } from "sumak/pg"
 *
 * db.selectFrom("shops").select("id").where(({ shops }) => stCovers(shops.area, point(29, 41))).toSQL()
 * // SELECT "id" FROM "shops" WHERE ST_Covers("area", $1::geometry)
 * ```
 */
export function stCovers<A extends SpatialArg, B extends SpatialLike<A>>(
  a: A,
  b: B,
): Expression<Maybe<A | B, boolean>> {
  return tested("ST_Covers", [a, b])
}

/**
 * True when the bounding boxes of the two overlap (`&&`): what a GiST index answers alone, without
 * a look at the shapes.
 *
 * @example
 * ```ts
 * import { stBoundingBoxOverlaps } from "sumak/pg"
 *
 * db.selectFrom("shops").select("id").where(({ shops }) => stBoundingBoxOverlaps(shops.area, { type: "LineString", coordinates: [[29, 41], [30, 42]] })).toSQL()
 * // SELECT "id" FROM "shops" WHERE ("area" && $1::geometry)
 * ```
 */
export function stBoundingBoxOverlaps<A extends SpatialArg, B extends SpatialLike<A>>(
  a: A,
  b: B,
): Expression<Maybe<A | B, boolean>> {
  return tested("st_bounding_box_overlaps", [a, b], "&&")
}

/**
 * The area: square meters for a `geography` column, the squared unit of the SRID for a `geometry`
 * column. 0 for a point or a line.
 *
 * @example
 * ```ts
 * import { stArea } from "sumak/pg"
 *
 * db.selectFrom("shops").select(({ shops }) => ({ x: stArea(shops.area) })).toSQL()
 * // SELECT ST_Area("area") AS "x" FROM "shops"
 * ```
 */
export function stArea<A extends SpatialExpression>(a: A): Expression<Maybe<A, number>> {
  return measured("ST_Area", [a])
}

/**
 * The length of a line: meters for a `geography` column, the unit of the SRID for a `geometry`
 * column. 0 for a point or a polygon.
 *
 * @example
 * ```ts
 * import { stLength } from "sumak/pg"
 *
 * db.selectFrom("shops").select(({ shops }) => ({ x: stLength(shops.route) })).toSQL()
 * // SELECT ST_Length("route") AS "x" FROM "shops"
 * ```
 */
export function stLength<A extends SpatialExpression>(a: A): Expression<Maybe<A, number>> {
  return measured("ST_Length", [a])
}

/**
 * The value as a GeoJSON object the database makes: with 9 decimal digits, or as many as
 * `maxDecimalDigits` says. A column with a shape already reads GeoJSON with every digit; this is
 * for fewer digits and for expressions. A value with an SRID other than 4326 gets a `crs` member.
 *
 * @example
 * ```ts
 * import { stAsGeoJSON } from "sumak/pg"
 *
 * db.selectFrom("shops").select(({ shops }) => ({ x: stAsGeoJSON(shops.location, { maxDecimalDigits: 6 }) })).toSQL()
 * // SELECT CAST(ST_AsGeoJSON("location", $1::integer) AS json) AS "x" FROM "shops"
 * ```
 */
export function stAsGeoJSON<A extends SpatialExpression>(
  a: A,
  options?: { readonly maxDecimalDigits?: number },
): Expression<Maybe<A, GeoJson>> {
  const digits = options?.maxDecimalDigits
  const args: unknown[] = [a]
  if (digits !== undefined) {
    nonNegativeInteger(digits, "stAsGeoJSON({ maxDecimalDigits })")
    args.push(new Expression(typedOperand(digits, "integer")))
  }
  return spatialCall("ST_AsGeoJSON", args, { result: jsonResultCodec, castTo: "json" })
}

const geoJsonTextCodec: Codec<unknown> = {
  name: "geojson",
  encode: (value, dialect) =>
    typeof value === "string" ? value : jsonCodec.encode(value, dialect),
  decode: (value) => value,
}

/**
 * A `geometry` with SRID 4326 from GeoJSON the database reads: text that came in as it is, an
 * object or a json column. A value for a typed column needs no call: write the GeoJSON object
 * itself.
 *
 * @example
 * ```ts
 * import { stContains, stGeomFromGeoJSON } from "sumak/pg"
 *
 * declare const body: string
 * db.selectFrom("shops").select("id").where(({ shops }) => stContains(shops.area, stGeomFromGeoJSON(body))).toSQL()
 * // SELECT "id" FROM "shops" WHERE ST_Contains("area", ST_GeomFromGeoJSON($1::text))
 * ```
 */
export function stGeomFromGeoJSON<G extends GeoJson = GeoJson>(
  json: string | G | PlaceholderMarker,
): Expression<SpatialValue<G, "geometry", 4326>>
export function stGeomFromGeoJSON<G extends GeoJson = GeoJson>(
  json: ExpressionLike<unknown>,
): Expression<SpatialValue<G, "geometry", 4326> | null>
export function stGeomFromGeoJSON(json: unknown): Expression<any> {
  return ruleCall("ST_GeomFromGeoJSON", [typedOperand(json, "text", geoJsonTextCodec)], {
    feature: "SPATIAL_FUNCTIONS",
    result: spatialCodec("geometry", 4326),
  })
}
