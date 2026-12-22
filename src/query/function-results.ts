import { MSSQL_ACTION_FUNCTION_NAME } from "../ast/mssql-action.ts"
import type { FunctionCallNode, FunctionHelper } from "../ast/nodes.ts"

/**
 * What a function returns, as far as decoding needs it:
 *
 * - `count`: a whole number the types call `number`;
 * - `number`: a number some clients send as text;
 * - `rounded`: the same for a number that is rounded by nature, so text of any size is one;
 * - `sum`, `average`: a value like those of its argument's column, or a number;
 * - `boolean`: `0` or `1` where the database has no boolean;
 * - `timestamp`: a `Date`, which some clients send as text;
 * - `json`: a JSON value, sent as text by some clients;
 * - `argument`: a value of its argument, so it has the codec of that argument's column;
 * - `arguments`: the same for a function that returns one of several arguments;
 * - `array`: an array of its argument's values;
 * - `arrayArgument`: the array it was given, changed;
 * - `element`: one element of its argument;
 * - `plain`: a value every client returns as its type says;
 * - `driver`: whatever the client returns: the type is the caller's or `unknown`.
 */
export type FunctionResult =
  | "count"
  | "number"
  | "rounded"
  | "sum"
  | "average"
  | "boolean"
  | "timestamp"
  | "json"
  | "argument"
  | "arguments"
  | "array"
  | "arrayArgument"
  | "element"
  | "plain"
  | "driver"

const BY_NAME: Readonly<Record<string, FunctionResult>> = {
  COUNT: "count",
  ROW_NUMBER: "count",
  RANK: "count",
  DENSE_RANK: "count",
  NTILE: "count",
  SUM: "sum",
  AVG: "average",
  STDDEV: "rounded",
  STDDEV_SAMP: "rounded",
  STDDEV_POP: "rounded",
  VARIANCE: "rounded",
  VAR_SAMP: "rounded",
  VAR_POP: "rounded",
  CORR: "rounded",
  COVAR_POP: "rounded",
  COVAR_SAMP: "rounded",
  REGR_SLOPE: "rounded",
  REGR_INTERCEPT: "rounded",
  REGR_R2: "rounded",
  PERCENTILE_CONT: "rounded",
  PERCENTILE_DISC: "number",
  BIT_AND: "number",
  BIT_OR: "number",
  BIT_XOR: "number",
  ABS: "number",
  ROUND: "number",
  CEIL: "number",
  FLOOR: "number",
  POWER: "rounded",
  SQRT: "rounded",
  LN: "rounded",
  LOG: "rounded",
  EXP: "rounded",
  SIGN: "number",
  PI: "number",
  DEGREES: "rounded",
  RADIANS: "rounded",
  SIN: "number",
  COS: "number",
  TAN: "number",
  LENGTH: "number",
  POSITION: "number",
  EXTRACT: "number",
  NEXTVAL: "number",
  CURRVAL: "number",
  SETVAL: "number",
  GROUPING: "number",
  ARRAY_LENGTH: "number",
  ARRAY_POSITION: "number",
  GENERATE_SERIES: "number",
  BOOL_AND: "boolean",
  BOOL_OR: "boolean",
  REGEXP_LIKE: "boolean",
  JSON_EXISTS: "boolean",
  NOW: "timestamp",
  CURRENT_TIMESTAMP: "timestamp",
  DATE_TRUNC: "timestamp",
  JSON_AGG: "json",
  JSONB_AGG: "json",
  JSON_ARRAYAGG: "json",
  JSON_GROUP_ARRAY: "json",
  JSON_BUILD_OBJECT: "json",
  JSONB_BUILD_OBJECT: "json",
  JSON_OBJECT: "json",
  JSON_GROUP_OBJECT: "json",
  JSON_QUERY: "json",
  TO_JSON: "json",
  TO_JSONB: "json",
  MIN: "argument",
  MAX: "argument",
  ANY_VALUE: "argument",
  NULLIF: "argument",
  FIRST_VALUE: "argument",
  LAST_VALUE: "argument",
  NTH_VALUE: "argument",
  COALESCE: "arguments",
  GREATEST: "arguments",
  LEAST: "arguments",
  LAG: "arguments",
  LEAD: "arguments",
  ARRAY_AGG: "array",
  ARRAY_APPEND: "arrayArgument",
  ARRAY_PREPEND: "arrayArgument",
  ARRAY_CAT: "arrayArgument",
  ARRAY_REMOVE: "arrayArgument",
  ARRAY_REPLACE: "arrayArgument",
  UNNEST: "element",
  STRING_AGG: "plain",
  UPPER: "plain",
  LOWER: "plain",
  CONCAT: "plain",
  SUBSTRING: "plain",
  TRIM: "plain",
  LTRIM: "plain",
  RTRIM: "plain",
  REPLACE: "plain",
  OVERLAY: "plain",
  REVERSE: "plain",
  REGEXP_REPLACE: "plain",
  REGEXP_MATCHES: "plain",
  REGEXP_SUBSTR: "plain",
  ARRAY_TO_STRING: "plain",
  MERGE_ACTION: "plain",
  [MSSQL_ACTION_FUNCTION_NAME]: "plain",
  JSON_VALUE: "driver",
  AGE: "driver",
  ARRAY_POSITIONS: "plain",
}

const BY_HELPER: Readonly<Record<FunctionHelper, FunctionResult>> = {
  round: "number",
  trunc: "number",
  random: "number",
  atan2: "number",
  dateDiffDay: "number",
  dateDiffMonth: "number",
  dateDiffYear: "number",
  l2Distance: "number",
  cosineDistance: "number",
  negativeInnerProduct: "number",
  l1Distance: "number",
  textRank: "number",
  jsonContains: "boolean",
  jsonContainedBy: "boolean",
  jsonHasKey: "boolean",
  jsonHasAnyKey: "boolean",
  jsonHasAllKeys: "boolean",
  jsonConcat: "json",
  jsonDeletePath: "json",
  jsonSet: "json",
  lpad: "plain",
  rpad: "plain",
  left: "plain",
  right: "plain",
  repeat: "plain",
  concatWs: "plain",
  tsHeadline: "plain",
  ftsHighlight: "plain",
}

/** The calls by name that were decoded before every function was: their callers rely on it. */
const ALSO_BY_CALLER: ReadonlySet<string> = new Set([
  "COUNT",
  "SUM",
  "AVG",
  "GENERATE_SERIES",
  "JSON_AGG",
  "JSONB_AGG",
  "JSON_ARRAYAGG",
  "JSON_GROUP_ARRAY",
  "JSON_BUILD_OBJECT",
  "JSONB_BUILD_OBJECT",
  "JSON_OBJECT",
  "JSON_GROUP_OBJECT",
  "TO_JSON",
  "TO_JSONB",
  "MIN",
  "MAX",
  "COALESCE",
  "NULLIF",
])

/** What a call returns; `undefined` for a function sumak does not know. */
export function functionResult(
  call: Pick<FunctionCallNode, "name" | "helper" | "byName" | "returningType">,
): FunctionResult | undefined {
  if (call.helper !== undefined) return BY_HELPER[call.helper]
  const name = call.name.toUpperCase()
  if (call.byName === true && !ALSO_BY_CALLER.has(name)) return "driver"
  if (name === "JSON_QUERY" && call.returningType !== undefined) return "driver"
  return Object.hasOwn(BY_NAME, name) ? BY_NAME[name] : undefined
}
