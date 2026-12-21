import type { FunctionHelper, TableFunctionNode } from "../ast/nodes.ts"
import type { FeatureKey } from "../dialect/features.ts"

/**
 * Function-name allowlists used by the BasePrinter. Split out of
 * `base.ts` so the lookup tables don't take up the first ~110 lines
 * of an already-large file. Pure data — no behavior here.
 */

/**
 * Functions that make sense only inside an `OVER (...)` window
 * clause. Emitting them as a bare call — `ROW_NUMBER()` without
 * `OVER` — is a runtime error on every dialect. The BasePrinter
 * traps the misuse at print time so the bug surfaces in the
 * typechecked build step instead of a driver error.
 *
 * @internal
 */
export const WINDOW_ONLY_FUNCTIONS: ReadonlySet<string> = new Set([
  "ROW_NUMBER",
  "RANK",
  "DENSE_RANK",
  "PERCENT_RANK",
  "CUME_DIST",
  "NTILE",
  "LAG",
  "LEAD",
  "FIRST_VALUE",
  "LAST_VALUE",
  "NTH_VALUE",
])

/**
 * Functions that read a group of rows and return one. A user-defined aggregate is not listed.
 *
 * @internal
 */
export const AGGREGATE_FUNCTIONS: ReadonlySet<string> = new Set([
  "COUNT",
  "SUM",
  "AVG",
  "MIN",
  "MAX",
  "ANY_VALUE",
  "STDDEV",
  "STDDEV_POP",
  "STDDEV_SAMP",
  "VARIANCE",
  "VAR_POP",
  "VAR_SAMP",
  "CORR",
  "COVAR_POP",
  "COVAR_SAMP",
  "REGR_SLOPE",
  "REGR_INTERCEPT",
  "REGR_R2",
  "STRING_AGG",
  "GROUP_CONCAT",
  "ARRAY_AGG",
  "JSON_AGG",
  "JSONB_AGG",
  "JSON_OBJECT_AGG",
  "PERCENTILE_CONT",
  "PERCENTILE_DISC",
  "MODE",
  "BIT_AND",
  "BIT_OR",
  "BIT_XOR",
  "BOOL_AND",
  "BOOL_OR",
])

/**
 * SQL:92 niladic functions — these are spelled as bare keywords,
 * without parentheses, on MSSQL. Other dialects accept either form
 * but the parens-free version is universally portable.
 *
 * @internal
 */
export const NILADIC_FUNCTIONS: ReadonlySet<string> = new Set([
  "CURRENT_TIMESTAMP",
  "CURRENT_DATE",
  "CURRENT_TIME",
  "CURRENT_USER",
  "SESSION_USER",
  "SYSTEM_USER",
  "LOCALTIME",
  "LOCALTIMESTAMP",
])

/**
 * Standard SQL / ANSI built-in functions whose names are
 * traditionally emitted uppercase for portability. Anything NOT in
 * this set is a user-defined function or third-party extension and
 * is emitted verbatim — users can write `"mixedCaseUdf"` or
 * `my_udf` and get back the exact casing they passed, which matters
 * for quoted identifiers in PG / case-sensitive MySQL collations.
 *
 * @internal
 */
export const STANDARD_FUNCTIONS: ReadonlySet<string> = new Set([
  // Aggregates
  "COUNT",
  "SUM",
  "AVG",
  "MIN",
  "MAX",
  "ANY_VALUE",
  "GROUPING",
  "STDDEV",
  "STDDEV_POP",
  "STDDEV_SAMP",
  "VARIANCE",
  "VAR_POP",
  "VAR_SAMP",
  "CORR",
  "COVAR_POP",
  "COVAR_SAMP",
  "REGR_SLOPE",
  "REGR_INTERCEPT",
  "REGR_R2",
  "STRING_AGG",
  "GROUP_CONCAT",
  "ARRAY_AGG",
  "JSON_AGG",
  "JSONB_AGG",
  "JSON_OBJECT_AGG",
  "PERCENTILE_CONT",
  "PERCENTILE_DISC",
  "MODE",
  "BIT_AND",
  "BIT_OR",
  "BIT_XOR",
  "BOOL_AND",
  "BOOL_OR",
  // Window
  "ROW_NUMBER",
  "RANK",
  "DENSE_RANK",
  "PERCENT_RANK",
  "CUME_DIST",
  "NTILE",
  "LAG",
  "LEAD",
  "FIRST_VALUE",
  "LAST_VALUE",
  "NTH_VALUE",
  // String
  "UPPER",
  "LOWER",
  "CONCAT",
  "SUBSTRING",
  "TRIM",
  "LTRIM",
  "RTRIM",
  "LENGTH",
  "CHAR_LENGTH",
  "REPLACE",
  "POSITION",
  "OVERLAY",
  "REVERSE",
  // Regex
  "REGEXP_REPLACE",
  "REGEXP_LIKE",
  "REGEXP_MATCHES",
  "REGEXP_SUBSTR",
  // Numeric
  "ABS",
  "ROUND",
  "CEIL",
  "CEILING",
  "FLOOR",
  "POWER",
  "SQRT",
  "GREATEST",
  "LEAST",
  "MOD",
  "LN",
  "LOG",
  "LOG10",
  "EXP",
  "SIGN",
  "PI",
  "DEGREES",
  "RADIANS",
  "SIN",
  "COS",
  "TAN",
  // Conditional
  "COALESCE",
  "NULLIF",
  // Cast / conversion
  "CAST",
  "CONVERT",
  // Date / time
  "EXTRACT",
  "DATE_TRUNC",
  "AGE",
  // JSON
  "JSON_BUILD_OBJECT",
  "JSONB_BUILD_OBJECT",
  "JSON_BUILD_ARRAY",
  "JSON_VALUE",
  "JSON_QUERY",
  "JSON_EXISTS",
  "TO_JSON",
  "TO_JSONB",
  // Full-text
  "FREETEXT",
  "CONTAINS",
  // MERGE projection (PG 17+ only — emits `MERGE_ACTION()` which PG
  // recognizes inside a `RETURNING` clause on a MERGE statement). The
  // function has no analogue on MSSQL (which uses `$action` in its
  // `OUTPUT` clause), so it's only meaningful inside `MERGE … RETURNING`.
  "MERGE_ACTION",
  // Sequence access — PG-only function-shape grammar. The base
  // BasePrinter.printFunctionCall asserts the `SEQUENCE_FNS` feature
  // flag when it sees any of these names, so MySQL / SQLite / MSSQL
  // refuse rather than emit lowercase calls the engines reject. MSSQL
  // has a different grammar (`NEXT VALUE FOR <seq>`) that isn't a
  // function call — supporting it cleanly needs its own AST node.
  "NEXTVAL",
  "CURRVAL",
  "SETVAL",
  // PG array functions — same uppercase-on-emit treatment as the other
  // standard names; `FUNCTION_FEATURES` makes the non-PG printers refuse them.
  "ARRAY_APPEND",
  "ARRAY_PREPEND",
  "ARRAY_CAT",
  "ARRAY_LENGTH",
  "ARRAY_POSITIONS",
  "ARRAY_POSITION",
  "ARRAY_REMOVE",
  "ARRAY_REPLACE",
  "ARRAY_TO_STRING",
  "UNNEST",
])

/** The feature of each function that makes a table. @internal */
export const TABLE_FUNCTION_FEATURES: Readonly<Record<TableFunctionNode["fn"], FeatureKey>> = {
  generate_series: "GENERATE_SERIES_FN",
  unnest: "PG_ARRAY_FNS",
  json_elements: "JSON_ELEMENTS_FN",
  json_entries: "JSON_ENTRIES_FN",
  string_split: "STRING_SPLIT_FN",
}

/**
 * The same for the calls a sumak function builds with a `helper`; one without an entry prints on
 * every dialect.
 *
 * @internal
 */
export const HELPER_FEATURES: Readonly<Partial<Record<FunctionHelper, FeatureKey>>> = {
  lpad: "PAD_FNS",
  rpad: "PAD_FNS",
  repeat: "REPEAT_FN",
  random: "RANDOM_FN",
  jsonContains: "JSON_CONTAINS_FN",
  jsonContainedBy: "JSONB_OPERATORS",
  jsonHasKey: "JSONB_OPERATORS",
  jsonHasAnyKey: "JSONB_OPERATORS",
  jsonHasAllKeys: "JSONB_OPERATORS",
  jsonConcat: "JSONB_OPERATORS",
  jsonDeletePath: "JSONB_OPERATORS",
  jsonSet: "JSONB_OPERATORS",
  l2Distance: "VECTOR_DISTANCE",
  cosineDistance: "VECTOR_DISTANCE",
  negativeInnerProduct: "VECTOR_DISTANCE",
  l1Distance: "VECTOR_DISTANCE",
  textRank: "FTS_RANK",
  tsHeadline: "FTS_HIGHLIGHT",
  ftsHighlight: "FTS_HIGHLIGHT",
}

/**
 * Function name → the feature that says which dialects accept it. The
 * BasePrinter checks this before any dialect rewrite, so
 * `src/dialect/features.ts` is the one place that decides whether a
 * function prints on a dialect; the printers only decide *how*.
 *
 * @internal
 */
export const FUNCTION_FEATURES: Readonly<Record<string, FeatureKey>> = {
  NEXTVAL: "SEQUENCE_FNS",
  CURRVAL: "SEQUENCE_FNS",
  SETVAL: "SEQUENCE_FNS",
  DATE_TRUNC: "DATE_TRUNC_FN",
  AGE: "AGE_FN",
  STDDEV: "STDDEV_FN",
  STDDEV_POP: "STDDEV_FN",
  STDDEV_SAMP: "STDDEV_FN",
  VARIANCE: "VARIANCE_FN",
  VAR_POP: "VARIANCE_FN",
  VAR_SAMP: "VARIANCE_FN",
  CORR: "LINEAR_REGRESSION_AGG",
  COVAR_POP: "LINEAR_REGRESSION_AGG",
  COVAR_SAMP: "LINEAR_REGRESSION_AGG",
  REGR_SLOPE: "LINEAR_REGRESSION_AGG",
  REGR_INTERCEPT: "LINEAR_REGRESSION_AGG",
  REGR_R2: "LINEAR_REGRESSION_AGG",
  REGEXP_REPLACE: "REGEXP_REPLACE_FN",
  REGEXP_LIKE: "REGEXP_LIKE_FN",
  REGEXP_MATCHES: "REGEXP_MATCHES_FN",
  REGEXP_SUBSTR: "REGEXP_SUBSTR_FN",
  REVERSE: "REVERSE_FN",
  OVERLAY: "OVERLAY_FN",
  GREATEST: "GREATEST_LEAST_FNS",
  LEAST: "GREATEST_LEAST_FNS",
  PI: "PI_FN",
  SIN: "TRIGONOMETRY_FNS",
  COS: "TRIGONOMETRY_FNS",
  TAN: "TRIGONOMETRY_FNS",
  DEGREES: "TRIGONOMETRY_FNS",
  RADIANS: "TRIGONOMETRY_FNS",
  ARRAY_APPEND: "PG_ARRAY_FNS",
  ARRAY_PREPEND: "PG_ARRAY_FNS",
  ARRAY_CAT: "PG_ARRAY_FNS",
  ARRAY_LENGTH: "PG_ARRAY_FNS",
  ARRAY_POSITIONS: "PG_ARRAY_FNS",
  ARRAY_POSITION: "PG_ARRAY_FNS",
  ARRAY_REMOVE: "PG_ARRAY_FNS",
  ARRAY_REPLACE: "PG_ARRAY_FNS",
  ARRAY_TO_STRING: "PG_ARRAY_FNS",
  UNNEST: "PG_ARRAY_FNS",
  ARRAY_AGG: "ARRAY_AGG",
  JSON_AGG: "JSON_AGG_FN",
  ANY_VALUE: "ANY_VALUE_FN",
  GROUPING: "GROUPING_FN",
  BIT_AND: "BIT_AGGREGATES",
  BIT_OR: "BIT_AGGREGATES",
  BIT_XOR: "BIT_XOR_AGG",
  BOOL_AND: "BOOL_AGGREGATES",
  BOOL_OR: "BOOL_AGGREGATES",
  NTH_VALUE: "NTH_VALUE_FN",
  PERCENTILE_CONT: "ORDERED_SET_AGGREGATES",
  PERCENTILE_DISC: "ORDERED_SET_AGGREGATES",
  JSON_VALUE: "JSON_VALUE_FN",
  JSON_QUERY: "JSON_QUERY_FN",
  JSON_EXISTS: "JSON_EXISTS_FN",
  JSON_BUILD_OBJECT: "JSON_BUILD_OBJECT_FN",
  TO_JSON: "TO_JSON_FN",
  STRING_AGG: "STRING_AGG",
  CURRENT_USER: "USER_FNS",
  SESSION_USER: "USER_FNS",
  SYSTEM_USER: "SYSTEM_USER_FN",
  LOCALTIME: "LOCAL_TIME_FNS",
  LOCALTIMESTAMP: "LOCAL_TIME_FNS",
}
