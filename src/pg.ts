export { pgDialect } from "./dialect/pg.ts"
export type { PgOptions } from "./dialect/pg.ts"
export * from "./query/functions-pg.ts"
export { generateSeries, jsonElements, jsonEntries, stringSplit } from "./query/table-functions.ts"
export {
  rangeAdjacent,
  rangeAfter,
  rangeBefore,
  rangeContainedBy,
  rangeContains,
  rangeContainsElement,
  rangeDifference,
  rangeIntersection,
  rangeIsEmpty,
  rangeLower,
  rangeNotExtendsLeft,
  rangeNotExtendsRight,
  rangeOverlaps,
  rangeUnion,
  rangeUpper,
} from "./query/ranges.ts"
export type {
  MultirangeValue,
  RangeElement,
  RangeEnd,
  RangeEndInput,
  RangeExpression,
  RangeLike,
  RangeValue,
  SameRangeKind,
} from "./query/ranges.ts"
export {
  trigramDistance,
  trigramSimilar,
  trigramSimilarity,
  trigramStrictWordDistance,
  trigramStrictWordSimilar,
  trigramStrictWordSimilarity,
  trigramWordDistance,
  trigramWordSimilar,
  trigramWordSimilarity,
} from "./query/trigram.ts"
export type { TrigramArg } from "./query/trigram.ts"
export {
  stArea,
  stAsGeoJSON,
  stBoundingBoxOverlaps,
  stContains,
  stCovers,
  stDistance,
  stDWithin,
  stGeomFromGeoJSON,
  stIntersects,
  stKnnDistance,
  stLength,
} from "./query/spatial.ts"
export type { SpatialArg, SpatialExpression, SpatialLike } from "./query/spatial.ts"
export {
  cidr,
  citext,
  datemultirange,
  daterange,
  geography,
  geometry,
  inet,
  int4multirange,
  int4range,
  int8multirange,
  int8range,
  macaddr,
  nummultirange,
  numrange,
  tsmultirange,
  tsrange,
  tstzmultirange,
  tstzrange,
  tsvector,
  vector,
} from "./schema/pg-types.ts"
export { point } from "./schema/spatial.ts"
export type {
  GeoJson,
  GeoJsonCollection,
  Position,
  PositionZ,
  ShapeValue,
  SpatialKind,
  SpatialShape,
  SpatialTag,
  SpatialValue,
} from "./schema/spatial.ts"
export type {
  BoundedRange,
  EmptyRange,
  MultirangeFactory,
  MultirangeInput,
  Range,
  RangeBounds,
  RangeFactory,
  RangeInput,
} from "./schema/range.ts"
