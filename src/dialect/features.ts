import { UnsupportedDialectFeatureError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import type { FeatureDef } from "./feature-defs.ts"
import * as defs from "./feature-defs.ts"
import type { Dialect, DialectLike } from "./types.ts"
import { ENGINE_NAMES, MINIMUM_VERSIONS, versionAtLeast } from "./version.ts"
import type { DialectVersion, Engine } from "./version.ts"

export type { FeatureDef }

/**
 * Central dialect-feature matrix: every feature of `feature-defs.ts` by name. Printers check
 * support against the features their engine refuses (`refused.ts`), DDL builders and callers with
 * {@link supportsFeature} or the {@link assertFeature} guard, so "does MariaDB 10.11 support
 * RETURNING on UPDATE?" has exactly one answer.
 */
export const FEATURES = {
  RETURNING: defs.RETURNING,
  RETURNING_UPDATE: defs.RETURNING_UPDATE,
  RETURNING_DELETE: defs.RETURNING_DELETE,
  UPDATE_ORDER_LIMIT: defs.UPDATE_ORDER_LIMIT,
  DISTINCT_ON: defs.DISTINCT_ON,
  INTERSECT_ALL: defs.INTERSECT_ALL,
  EXCEPT_ALL: defs.EXCEPT_ALL,
  BETWEEN_SYMMETRIC: defs.BETWEEN_SYMMETRIC,
  IS_DISTINCT_FROM: defs.IS_DISTINCT_FROM,
  ILIKE: defs.ILIKE,
  FETCH_WITH_TIES: defs.FETCH_WITH_TIES,
  LATERAL_JOIN: defs.LATERAL_JOIN,
  TABLESAMPLE: defs.TABLESAMPLE,
  CTE_MATERIALIZED: defs.CTE_MATERIALIZED,
  RECURSIVE_SEARCH_CYCLE: defs.RECURSIVE_SEARCH_CYCLE,
  GENERATE_SERIES_FN: defs.GENERATE_SERIES_FN,
  JSON_ELEMENTS_FN: defs.JSON_ELEMENTS_FN,
  JSON_ENTRIES_FN: defs.JSON_ENTRIES_FN,
  STRING_SPLIT_FN: defs.STRING_SPLIT_FN,
  FULL_OUTER_JOIN: defs.FULL_OUTER_JOIN,
  ON_CONFLICT: defs.ON_CONFLICT,
  ON_CONFLICT_CONSTRAINT: defs.ON_CONFLICT_CONSTRAINT,
  ON_DUPLICATE_KEY_UPDATE: defs.ON_DUPLICATE_KEY_UPDATE,
  INSERT_OR_IGNORE: defs.INSERT_OR_IGNORE,
  INSERT_OVERRIDING: defs.INSERT_OVERRIDING,
  MERGE_STATEMENT: defs.MERGE_STATEMENT,
  MERGE_RETURNING: defs.MERGE_RETURNING,
  FOR_UPDATE: defs.FOR_UPDATE,
  FOR_NO_KEY_UPDATE: defs.FOR_NO_KEY_UPDATE,
  FOR_UPDATE_OF: defs.FOR_UPDATE_OF,
  SKIP_LOCKED: defs.SKIP_LOCKED,
  NOWAIT: defs.NOWAIT,
  WINDOW_FUNCTIONS: defs.WINDOW_FUNCTIONS,
  WINDOW_NULL_TREATMENT: defs.WINDOW_NULL_TREATMENT,
  WINDOW_FRAME_ROWS: defs.WINDOW_FRAME_ROWS,
  WINDOW_FRAME_RANGE: defs.WINDOW_FRAME_RANGE,
  WINDOW_FRAME_GROUPS: defs.WINDOW_FRAME_GROUPS,
  FRAME_EXCLUDE: defs.FRAME_EXCLUDE,
  FILTER_WHERE: defs.FILTER_WHERE,
  STRING_AGG: defs.STRING_AGG,
  GROUP_CONCAT: defs.GROUP_CONCAT,
  ARRAY_AGG: defs.ARRAY_AGG,
  JSON_AGG_FN: defs.JSON_AGG_FN,
  ANY_VALUE_FN: defs.ANY_VALUE_FN,
  ORDERED_SET_AGGREGATES: defs.ORDERED_SET_AGGREGATES,
  STDDEV_FN: defs.STDDEV_FN,
  VARIANCE_FN: defs.VARIANCE_FN,
  LINEAR_REGRESSION_AGG: defs.LINEAR_REGRESSION_AGG,
  BIT_AGGREGATES: defs.BIT_AGGREGATES,
  BIT_XOR_AGG: defs.BIT_XOR_AGG,
  BOOL_AGGREGATES: defs.BOOL_AGGREGATES,
  NTH_VALUE_FN: defs.NTH_VALUE_FN,
  ARRAY_LITERALS: defs.ARRAY_LITERALS,
  ARRAY_CONTAINS_OPS: defs.ARRAY_CONTAINS_OPS,
  PG_ARRAY_FNS: defs.PG_ARRAY_FNS,
  QUANTIFIED_SUBQUERY: defs.QUANTIFIED_SUBQUERY,
  QUANTIFIED_ARRAY: defs.QUANTIFIED_ARRAY,
  GROUPING_SETS: defs.GROUPING_SETS,
  GROUPING_CUBE: defs.GROUPING_CUBE,
  GROUPING_ROLLUP: defs.GROUPING_ROLLUP,
  GROUPING_FN: defs.GROUPING_FN,
  JSON_ARROW: defs.JSON_ARROW,
  JSON_PATH_ARROW: defs.JSON_PATH_ARROW,
  JSON_CONTAINS_FN: defs.JSON_CONTAINS_FN,
  JSONB_OPERATORS: defs.JSONB_OPERATORS,
  VECTOR_DISTANCE: defs.VECTOR_DISTANCE,
  RANGE_OPERATORS: defs.RANGE_OPERATORS,
  SPATIAL_FUNCTIONS: defs.SPATIAL_FUNCTIONS,
  TRIGRAM_SEARCH: defs.TRIGRAM_SEARCH,
  JSONB: defs.JSONB,
  IS_JSON_PREDICATE: defs.IS_JSON_PREDICATE,
  IS_JSON_KIND: defs.IS_JSON_KIND,
  JSON_VALUE_FN: defs.JSON_VALUE_FN,
  JSON_QUERY_FN: defs.JSON_QUERY_FN,
  JSON_EXISTS_FN: defs.JSON_EXISTS_FN,
  JSON_BUILD_OBJECT_FN: defs.JSON_BUILD_OBJECT_FN,
  TO_JSON_FN: defs.TO_JSON_FN,
  FTS_TSVECTOR: defs.FTS_TSVECTOR,
  FTS_WEB_QUERY: defs.FTS_WEB_QUERY,
  FTS_RANK: defs.FTS_RANK,
  FTS_HIGHLIGHT: defs.FTS_HIGHLIGHT,
  FTS_MATCH: defs.FTS_MATCH,
  FTS_SQLITE_MATCH: defs.FTS_SQLITE_MATCH,
  FTS_MSSQL_CONTAINS: defs.FTS_MSSQL_CONTAINS,
  REGEXP_REPLACE_FN: defs.REGEXP_REPLACE_FN,
  REGEXP_LIKE_FN: defs.REGEXP_LIKE_FN,
  REGEXP_MATCHES_FN: defs.REGEXP_MATCHES_FN,
  REGEXP_SUBSTR_FN: defs.REGEXP_SUBSTR_FN,
  OVERLAY_FN: defs.OVERLAY_FN,
  REVERSE_FN: defs.REVERSE_FN,
  TRIM_CHARS_ARG: defs.TRIM_CHARS_ARG,
  USER_FNS: defs.USER_FNS,
  SYSTEM_USER_FN: defs.SYSTEM_USER_FN,
  LOCAL_TIME_FNS: defs.LOCAL_TIME_FNS,
  EXTRACT_FN: defs.EXTRACT_FN,
  DATE_TRUNC_FN: defs.DATE_TRUNC_FN,
  AGE_FN: defs.AGE_FN,
  GREATEST_LEAST_FNS: defs.GREATEST_LEAST_FNS,
  PI_FN: defs.PI_FN,
  TRIGONOMETRY_FNS: defs.TRIGONOMETRY_FNS,
  TEMPORAL_FOR_SYSTEM_TIME: defs.TEMPORAL_FOR_SYSTEM_TIME,
  IF_NOT_EXISTS_TABLE: defs.IF_NOT_EXISTS_TABLE,
  IF_EXISTS_DROP: defs.IF_EXISTS_DROP,
  RENAME_COLUMN: defs.RENAME_COLUMN,
  CREATE_VIEW: defs.CREATE_VIEW,
  OR_REPLACE_VIEW: defs.OR_REPLACE_VIEW,
  MATERIALIZED_VIEW: defs.MATERIALIZED_VIEW,
  MATERIALIZED_VIEW_CONCURRENT_REFRESH: defs.MATERIALIZED_VIEW_CONCURRENT_REFRESH,
  GIN_INDEX: defs.GIN_INDEX,
  GIST_INDEX: defs.GIST_INDEX,
  PARTIAL_INDEX: defs.PARTIAL_INDEX,
  INDEX_INCLUDE: defs.INDEX_INCLUDE,
  INDEX_OPCLASS: defs.INDEX_OPCLASS,
  INDEX_NULLS_ORDER: defs.INDEX_NULLS_ORDER,
  INDEX_STORAGE_PARAMS: defs.INDEX_STORAGE_PARAMS,
  INDEX_PREFIX_LENGTH: defs.INDEX_PREFIX_LENGTH,
  INDEX_EXPRESSIONS: defs.INDEX_EXPRESSIONS,
  INDEX_COLLATE: defs.INDEX_COLLATE,
  INDEX_METHOD: defs.INDEX_METHOD,
  EXCLUDE_CONSTRAINTS: defs.EXCLUDE_CONSTRAINTS,
  DEFERRABLE_FOREIGN_KEYS: defs.DEFERRABLE_FOREIGN_KEYS,
  DEFERRABLE_UNIQUE: defs.DEFERRABLE_UNIQUE,
  ON_UPDATE_NOW: defs.ON_UPDATE_NOW,
  PARTITIONED_TABLES: defs.PARTITIONED_TABLES,
  CASCADE_DROP: defs.CASCADE_DROP,
  OBJECT_COMMENTS: defs.OBJECT_COMMENTS,
  SEQUENCES: defs.SEQUENCES,
  PAD_FNS: defs.PAD_FNS,
  REPEAT_FN: defs.REPEAT_FN,
  RANDOM_FN: defs.RANDOM_FN,
  SEQUENCE_FNS: defs.SEQUENCE_FNS,
  TRUNCATE_TABLE: defs.TRUNCATE_TABLE,
  TRUNCATE_PG_OPTIONS: defs.TRUNCATE_PG_OPTIONS,
  VACUUM_STMT: defs.VACUUM_STMT,
  ANALYZE_STMT: defs.ANALYZE_STMT,
  REINDEX_STMT: defs.REINDEX_STMT,
  ROW_LEVEL_SECURITY: defs.ROW_LEVEL_SECURITY,
  ROLES: defs.ROLES,
  EXTENSIONS: defs.EXTENSIONS,
  ALTER_COLUMN: defs.ALTER_COLUMN,
  ALTER_TABLE_CONSTRAINTS: defs.ALTER_TABLE_CONSTRAINTS,
  CUSTOM_TYPES: defs.CUSTOM_TYPES,
  LOCK_TABLE_STMT: defs.LOCK_TABLE_STMT,
  COPY_STMT: defs.COPY_STMT,
  CREATE_FUNCTION: defs.CREATE_FUNCTION,
  CREATE_TRIGGER: defs.CREATE_TRIGGER,
  PUBSUB: defs.PUBSUB,
  TX_ISOLATION_INLINE: defs.TX_ISOLATION_INLINE,
  TX_READ_ONLY_INLINE: defs.TX_READ_ONLY_INLINE,
  TX_COMMIT_CHAIN: defs.TX_COMMIT_CHAIN,
  TX_ROLLBACK_CHAIN: defs.TX_ROLLBACK_CHAIN,
  TX_CONSISTENT_SNAPSHOT: defs.TX_CONSISTENT_SNAPSHOT,
  TX_SQLITE_LOCKING: defs.TX_SQLITE_LOCKING,
  TX_DEFERRABLE: defs.TX_DEFERRABLE,
  TX_RELEASE_SAVEPOINT: defs.TX_RELEASE_SAVEPOINT,
  TX_SNAPSHOT_ISOLATION: defs.TX_SNAPSHOT_ISOLATION,
  EXPLAIN_ANALYZE: defs.EXPLAIN_ANALYZE,
  EXPLAIN_JSON: defs.EXPLAIN_JSON,
  EXPLAIN_YAML: defs.EXPLAIN_YAML,
  EXPLAIN_XML: defs.EXPLAIN_XML,
  EXPLAIN_TREE: defs.EXPLAIN_TREE,
  CAST_AS_JSON: defs.CAST_AS_JSON,
  JSON_RETURNING_CLAUSE: defs.JSON_RETURNING_CLAUSE,
  WITH_BEFORE_UPDATE_DELETE: defs.WITH_BEFORE_UPDATE_DELETE,
} as const satisfies Record<string, FeatureDef>

export type FeatureName = keyof typeof FEATURES
export type FeatureKey = FeatureName

type PgKnown = ["15", "16", "17", "18", "19"]
type MariadbKnown = ["10.11", "11.4", "11.8", "12.3", "13.0", "13.1", "13.2"]
type Known = { pg: PgKnown; mariadb: MariadbKnown }
type Minimum = { pg: "15"; mariadb: "10.11" }

/** The features whose availability depends on a literal version, and the first version that has each. */
export interface TypedSince {
  MERGE_RETURNING: { pg: "17" }
  RETURNING: { mariadb: "10.11" }
  RETURNING_DELETE: { mariadb: "10.11" }
  RETURNING_UPDATE: { mariadb: "13.0" }
}

type EngineOf<D> = D extends { readonly "~flavor": "mariadb" }
  ? "mariadb"
  : D extends "pg"
    ? "pg"
    : D extends "mysql"
      ? "mysql"
      : D extends "sqlite"
        ? "sqlite"
        : D extends "mssql"
          ? "mssql"
          : never
type VersionOf<D, E> = D extends { readonly "~version": infer V extends string }
  ? V
  : E extends keyof Minimum
    ? Minimum[E]
    : never
type From<T extends readonly string[], Min extends string> = T extends readonly [
  infer H extends string,
  ...infer R extends readonly string[],
]
  ? H extends Min
    ? T
    : From<R, Min>
  : []
type AtLeast<D, E extends keyof Known, Min extends string> =
  VersionOf<D, E> extends From<Known[E], Min>[number] ? true : false
type BaseSupports<
  D extends SQLDialect,
  F extends FeatureName,
> = D extends (typeof FEATURES)[F]["dialects"][number] ? true : false

/**
 * True when feature `F` is supported by dialect `D`, resolved at the type level. A dialect created
 * with a literal `version` (and, for MySQL, `flavor`) is read for the features in {@link TypedSince};
 * every other feature is checked when the statement is printed.
 */
export type Supports<D extends SQLDialect, F extends FeatureName> = D extends SQLDialect
  ? F extends keyof TypedSince
    ? EngineOf<D> extends infer E extends keyof TypedSince[F]
      ? E extends keyof Known
        ? AtLeast<D, E, TypedSince[F][E] & string>
        : BaseSupports<D, F>
      : BaseSupports<D, F>
    : BaseSupports<D, F>
  : never

interface Resolved {
  readonly name: SQLDialect
  readonly engine: Engine
  readonly version: DialectVersion
}

function resolve(dialect: DialectLike): Resolved {
  return typeof dialect === "string"
    ? { name: dialect, engine: dialect, version: MINIMUM_VERSIONS[dialect] }
    : dialect
}

/** `supportsFeature()` for a feature given as its definition. */
export function supportsDef(dialect: DialectLike, def: FeatureDef): boolean {
  const { engine, version } = resolve(dialect)
  const since = def.since[engine]
  return since !== undefined && versionAtLeast(version, since)
}

/**
 * True when the feature exists at the dialect's version. A dialect name means the oldest version
 * sumak supports; a `Dialect` value reads its own `version` and, for MySQL, its flavor.
 */
export function supportsFeature(dialect: DialectLike, feature: FeatureKey): boolean {
  return supportsDef(dialect, FEATURES[feature])
}

function joinEngines(engines: readonly string[]): string {
  if (engines.length <= 1) return engines.join("")
  return `${engines.slice(0, -1).join(", ")} or ${engines[engines.length - 1]}`
}

/**
 * The error for a feature the dialect does not have: it names the version or the engines that do.
 * `form` names what the statement wrote, when the label stands for several forms, and `hint` what to
 * do about it, when the hint of the entry does not fit the form or the engine.
 */
export function unsupportedDef(
  dialect: DialectLike,
  def: FeatureDef,
  form: string = def.label,
  hint: string = def.hint,
): UnsupportedDialectFeatureError {
  const { engine, version } = resolve(dialect)
  const since = def.since[engine]
  const alternatives = (Object.keys(def.since) as Engine[]).filter((e) => e !== engine)
  if (since !== undefined) {
    return new UnsupportedDialectFeatureError(engine, form, {
      message: `${form} needs ${ENGINE_NAMES[engine]} ${since} or later; this dialect is ${version.raw}. ${hint}`,
      alternatives,
      since,
    })
  }
  const run = alternatives.length > 0 ? ` Run on ${joinEngines(alternatives)}.` : ""
  return new UnsupportedDialectFeatureError(engine, form, {
    message: `${form} is not supported in ${engine} ${version.raw}. ${hint}${run}`,
    alternatives,
  })
}

/** `unsupportedDef()` for a feature given by name. */
export function unsupportedFeature(
  dialect: DialectLike,
  feature: FeatureKey,
  form?: string,
  hint?: string,
): UnsupportedDialectFeatureError {
  return unsupportedDef(dialect, FEATURES[feature], form, hint)
}

const MYSQL_FAMILY = ["mysql", "mariadb"] as const satisfies readonly Engine[]

/** The engines of dialect names: `mysql` stands for MySQL and MariaDB. */
export function enginesOf(names: readonly string[]): readonly Engine[] {
  return names.flatMap((name) => (name === "mysql" ? MYSQL_FAMILY : [name as Engine]))
}

/**
 * The error for a form no entry of {@link FEATURES} stands for: a combination of clauses, or an
 * option sumak cannot print here. `runsOn` holds the engines sumak does print it for.
 */
export function unsupportedForm(
  dialect: DialectLike | Engine,
  form: string,
  runsOn: readonly Engine[] = [],
): UnsupportedDialectFeatureError {
  const engine = typeof dialect === "string" ? dialect : dialect.engine
  const alternatives = runsOn.filter((e) => e !== engine)
  const run = alternatives.length > 0 ? `. Run on ${joinEngines(alternatives)}.` : ""
  return new UnsupportedDialectFeatureError(engine, form, {
    message: `${form} is not supported in ${engine}${run}`,
    alternatives,
  })
}

/**
 * Throw {@link UnsupportedDialectFeatureError} if the dialect does not have the feature at its
 * version. Use at the printer entry point for any clause that has unambiguous per-dialect
 * availability.
 */
export function assertFeature(dialect: DialectLike, feature: FeatureKey): void {
  assertDef(dialect, FEATURES[feature])
}

/** `assertFeature()` for a feature given as its definition. */
export function assertDef(dialect: DialectLike, def: FeatureDef): void {
  if (!supportsDef(dialect, def)) throw unsupportedDef(dialect, def)
}

/**
 * Returns the sorted list of dialects that support `feature`. Useful
 * for error messages ("supported by: pg, mysql") and for parity-matrix
 * tests that iterate dialect/feature pairs.
 */
export function dialectsForFeature(feature: FeatureKey): readonly SQLDialect[] {
  return FEATURES[feature].dialects
}

export type { Dialect }
