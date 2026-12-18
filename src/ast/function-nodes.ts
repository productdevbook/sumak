import { InvalidExpressionError } from "../errors.ts"
import { notifyUnsafeUsage } from "../security.ts"
import { validateFunctionName } from "../utils/security.ts"
import { fn as rawFn, lit as rawLit, star as rawStar } from "./expression.ts"
import { MSSQL_ACTION_FUNCTION_NAME } from "./mssql-action.ts"
import type {
  ExpressionNode,
  FullTextSearchMode,
  FullTextSearchNode,
  FunctionCallNode,
  TupleNode,
} from "./nodes.ts"

export type DateIntervalUnit = "year" | "month" | "week" | "day" | "hour" | "minute" | "second"

/**
 * The expression nodes of the SQL functions: one place that knows how each is spelled and which
 * arguments it refuses, used by the typed builders in `query/`.
 */

export function assertMinArity(name: string, args: readonly unknown[], min: number): void {
  if (args.length < min) {
    const words = ["zero", "one", "two", "three"]
    const count = min < words.length ? words[min] : String(min)
    throw new InvalidExpressionError(
      `${name}() requires at least ${count} argument${min === 1 ? "" : "s"}, got ${args.length}`,
    )
  }
}

const EXTRACT_FIELDS: ReadonlySet<string> = new Set([
  "YEAR",
  "MONTH",
  "DAY",
  "HOUR",
  "MINUTE",
  "SECOND",
  "DOW",
  "DOY",
  "WEEK",
  "QUARTER",
  "EPOCH",
  "ISOYEAR",
  "ISODOW",
  "MILLISECOND",
  "MILLISECONDS",
  "MICROSECOND",
  "MICROSECONDS",
  "CENTURY",
  "DECADE",
  "MILLENNIUM",
  "TIMEZONE",
  "TIMEZONE_HOUR",
  "TIMEZONE_MINUTE",
])

const DATE_INTERVAL_UNITS: ReadonlySet<DateIntervalUnit> = new Set([
  "year",
  "month",
  "week",
  "day",
  "hour",
  "minute",
  "second",
])

const SEQUENCE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_$]*(?:\.[A-Za-z_][A-Za-z0-9_$]*)?$/

function validateSequenceName(name: string): void {
  if (typeof name !== "string" || !SEQUENCE_NAME_RE.test(name)) {
    throw new InvalidExpressionError(
      `Sequence name "${String(name)}" is invalid — must be a SQL identifier ` +
        `(optionally schema-qualified as "schema.seq"). Reach for sql.unsafe() ` +
        "if your sequence name is genuinely exotic.",
    )
  }
}

function binOp(op: string, left: ExpressionNode, right: ExpressionNode): ExpressionNode {
  return { type: "binary_op", op, left, right }
}

export function caseExpression(
  operand: ExpressionNode | undefined,
  whens: { condition: ExpressionNode; result: ExpressionNode }[],
  else_: ExpressionNode | undefined,
): ExpressionNode {
  if (whens.length === 0) {
    throw new InvalidExpressionError(
      "case_().end() — CASE requires at least one .when(cond, result) before .end().",
    )
  }
  return { type: "case", operand, whens, else_ }
}

export function arrayLiteral(elements: ExpressionNode[]): ExpressionNode {
  return { type: "array_expr", elements }
}

export function jsonBuildObject(...pairs: [string, ExpressionNode][]): ExpressionNode {
  assertMinArity("jsonBuildObject", pairs, 1)
  const args: ExpressionNode[] = []
  for (const [key, value] of pairs) {
    args.push(rawLit(key))
    args.push(value)
  }
  return rawFn("JSON_BUILD_OBJECT", args)
}

export function quantified(
  quantifier: "ANY" | "ALL" | "SOME",
  node: ExpressionNode,
): ExpressionNode {
  if (
    node.type !== "subquery" &&
    node.type !== "array_expr" &&
    node.type !== "param" &&
    node.type !== "literal" &&
    node.type !== "raw"
  ) {
    throw new InvalidExpressionError(
      `${quantifier}(…) operand must be a subquery, array literal, or array param; got ${node.type}.`,
    )
  }
  return { type: "quantified", quantifier, operand: node }
}

export function any(operand: ExpressionNode): ExpressionNode {
  return quantified("ANY", operand)
}

export function all(operand: ExpressionNode): ExpressionNode {
  return quantified("ALL", operand)
}

export function grouping(
  kind: "grouping_sets" | "cube" | "rollup",
  sets: ReadonlyArray<ReadonlyArray<ExpressionNode>>,
): ExpressionNode {
  if (sets.length === 0) {
    throw new InvalidExpressionError(
      `${kind === "grouping_sets" ? "groupingSets" : kind}() requires at least one group.`,
    )
  }
  if (kind !== "grouping_sets" && sets[0]!.length === 0) {
    throw new InvalidExpressionError(`${kind}() requires at least one grouping expression.`)
  }
  return { type: "grouping", kind, sets: sets.map((s) => [...s]) }
}

export function groupingSets(sets: ReadonlyArray<ReadonlyArray<ExpressionNode>>): ExpressionNode {
  return grouping("grouping_sets", sets)
}

export function cube(...columns: ExpressionNode[]): ExpressionNode {
  return grouping("cube", [columns])
}

export function rollup(...columns: ExpressionNode[]): ExpressionNode {
  return grouping("rollup", [columns])
}

export function dateInterval(
  fnName: "dateAdd" | "dateSub",
  expr: ExpressionNode,
  amount: number,
  unit: DateIntervalUnit,
): ExpressionNode {
  if (!Number.isFinite(amount) || !Number.isInteger(amount)) {
    throw new InvalidExpressionError(
      `${fnName}(): amount must be a finite integer, got ${String(amount)}.`,
    )
  }
  if (!DATE_INTERVAL_UNITS.has(unit)) {
    throw new InvalidExpressionError(
      `${fnName}(): unknown unit "${String(unit)}". Allowed: ${Array.from(DATE_INTERVAL_UNITS).join(", ")}.`,
    )
  }
  const signedAmount = fnName === "dateSub" ? -amount : amount
  return { type: "date_interval", expr, amount: signedAmount, unit }
}

export function dateAdd(
  expr: ExpressionNode,
  amount: number,
  unit: DateIntervalUnit,
): ExpressionNode {
  return dateInterval("dateAdd", expr, amount, unit)
}

export function dateSub(
  expr: ExpressionNode,
  amount: number,
  unit: DateIntervalUnit,
): ExpressionNode {
  return dateInterval("dateSub", expr, amount, unit)
}

export function count(expr?: ExpressionNode): ExpressionNode {
  return rawFn("COUNT", [expr ?? rawStar()])
}

interface OrderedBy {
  expr: ExpressionNode
  direction?: "ASC" | "DESC"
}

function ordered(orderBy: OrderedBy[] | undefined) {
  return orderBy?.map((o) => ({ expr: o.expr, direction: o.direction ?? "ASC" }))
}

export function stringAgg(
  expr: ExpressionNode,
  delimiter: string,
  orderBy?: OrderedBy[],
): ExpressionNode {
  return {
    type: "function_call",
    name: "STRING_AGG",
    args: [expr, rawLit(delimiter)],
    orderBy: ordered(orderBy),
  }
}

export function arrayAgg(expr: ExpressionNode, orderBy?: OrderedBy[]): ExpressionNode {
  return { type: "function_call", name: "ARRAY_AGG", args: [expr], orderBy: ordered(orderBy) }
}

export function coalesce(...args: ExpressionNode[]): ExpressionNode {
  // Every dialect rejects `COALESCE()`. Catch at build time so the error
  // points at the caller, not at the driver's eventual parse failure.
  assertMinArity("coalesce", args, 1)
  return rawFn("COALESCE", args)
}

export function nullif(a: ExpressionNode, b: ExpressionNode): ExpressionNode {
  return rawFn("NULLIF", [a, b])
}

export function greatest(...args: ExpressionNode[]): ExpressionNode {
  // Each dialect that supports GREATEST rejects the zero-arg form;
  // one-arg is technically legal on some but nonsensical.
  assertMinArity("greatest", args, 2)
  return rawFn("GREATEST", args)
}

export function least(...args: ExpressionNode[]): ExpressionNode {
  assertMinArity("least", args, 2)
  return rawFn("LEAST", args)
}

export function rowNumber(): ExpressionNode {
  return rawFn("ROW_NUMBER", [])
}

export function rank(): ExpressionNode {
  return rawFn("RANK", [])
}

export function denseRank(): ExpressionNode {
  return rawFn("DENSE_RANK", [])
}

export function ntile(n: number): ExpressionNode {
  return rawFn("NTILE", [rawLit(n)])
}

export function lag(
  expr: ExpressionNode,
  offset?: number,
  defaultValue?: ExpressionNode,
): ExpressionNode {
  const args: ExpressionNode[] = [expr]
  if (offset !== undefined) args.push(rawLit(offset))
  if (defaultValue !== undefined) args.push(defaultValue)
  return rawFn("LAG", args)
}

export function lead(
  expr: ExpressionNode,
  offset?: number,
  defaultValue?: ExpressionNode,
): ExpressionNode {
  const args: ExpressionNode[] = [expr]
  if (offset !== undefined) args.push(rawLit(offset))
  if (defaultValue !== undefined) args.push(defaultValue)
  return rawFn("LEAD", args)
}

export function upper(expr: ExpressionNode): ExpressionNode {
  return rawFn("UPPER", [expr])
}

export function lower(expr: ExpressionNode): ExpressionNode {
  return rawFn("LOWER", [expr])
}

export function concat(...args: ExpressionNode[]): ExpressionNode {
  assertMinArity("concat", args, 1)
  return rawFn("CONCAT", args)
}

export function substring(expr: ExpressionNode, start: number, length?: number): ExpressionNode {
  const args: ExpressionNode[] = [expr, rawLit(start)]
  if (length !== undefined) args.push(rawLit(length))
  return rawFn("SUBSTRING", args)
}

export function trim(expr: ExpressionNode): ExpressionNode {
  return rawFn("TRIM", [expr])
}

export function ltrim(expr: ExpressionNode, chars?: ExpressionNode): ExpressionNode {
  const args: ExpressionNode[] = [expr]
  if (chars !== undefined) args.push(chars)
  return rawFn("LTRIM", args)
}

export function rtrim(expr: ExpressionNode, chars?: ExpressionNode): ExpressionNode {
  const args: ExpressionNode[] = [expr]
  if (chars !== undefined) args.push(chars)
  return rawFn("RTRIM", args)
}

export function length(expr: ExpressionNode): ExpressionNode {
  return rawFn("LENGTH", [expr])
}

export function replace(
  haystack: ExpressionNode,
  needle: ExpressionNode,
  replacement: ExpressionNode,
): ExpressionNode {
  return rawFn("REPLACE", [haystack, needle, replacement])
}

export function position(needle: ExpressionNode, haystack: ExpressionNode): ExpressionNode {
  const fnNode: FunctionCallNode = {
    type: "function_call",
    name: "POSITION",
    args: [needle, haystack],
    isPositionCall: true,
  }
  return fnNode
}

export function overlay(
  target: ExpressionNode,
  replacement: ExpressionNode,
  from: number,
  count?: number,
): ExpressionNode {
  const args: ExpressionNode[] = [target, replacement, rawLit(from)]
  if (count !== undefined) args.push(rawLit(count))
  const fnNode: FunctionCallNode = {
    type: "function_call",
    name: "OVERLAY",
    args,
    isOverlayCall: true,
  }
  return fnNode
}

export function reverse(expr: ExpressionNode): ExpressionNode {
  return rawFn("REVERSE", [expr])
}

export function regexpReplace(
  haystack: ExpressionNode,
  pattern: string,
  replacement: string,
  flags?: string,
): ExpressionNode {
  const args: ExpressionNode[] = [haystack, rawLit(pattern), rawLit(replacement)]
  if (flags !== undefined) args.push(rawLit(flags))
  return rawFn("REGEXP_REPLACE", args)
}

export function regexpLike(
  haystack: ExpressionNode,
  pattern: string,
  flags?: string,
): ExpressionNode {
  const args: ExpressionNode[] = [haystack, rawLit(pattern)]
  if (flags !== undefined) args.push(rawLit(flags))
  return rawFn("REGEXP_LIKE", args)
}

export function regexpMatches(
  haystack: ExpressionNode,
  pattern: string,
  flags?: string,
): ExpressionNode {
  const args: ExpressionNode[] = [haystack, rawLit(pattern)]
  if (flags !== undefined) args.push(rawLit(flags))
  return rawFn("REGEXP_MATCHES", args)
}

export function regexpSubstr(
  haystack: ExpressionNode,
  pattern: string,
  position?: number,
  occurrence?: number,
  flags?: string,
): ExpressionNode {
  const args: ExpressionNode[] = [haystack, rawLit(pattern)]
  if (position !== undefined) {
    args.push(rawLit(position))
    if (occurrence !== undefined) {
      args.push(rawLit(occurrence))
      if (flags !== undefined) {
        args.push(rawLit(flags))
      }
    } else if (flags !== undefined) {
      throw new InvalidExpressionError(
        "regexpSubstr(): flags requires occurrence to be set (pass an explicit occurrence index, e.g. 1).",
      )
    }
  } else if (occurrence !== undefined || flags !== undefined) {
    throw new InvalidExpressionError(
      "regexpSubstr(): position must be set when passing occurrence or flags.",
    )
  }
  return rawFn("REGEXP_SUBSTR", args)
}

export function abs(expr: ExpressionNode): ExpressionNode {
  return rawFn("ABS", [expr])
}

export function round(expr: ExpressionNode, precision?: number): ExpressionNode {
  const args: ExpressionNode[] = [expr]
  if (precision !== undefined) args.push(rawLit(precision))
  return rawFn("ROUND", args)
}

export function ceil(expr: ExpressionNode): ExpressionNode {
  return rawFn("CEIL", [expr])
}

export function floor(expr: ExpressionNode): ExpressionNode {
  return rawFn("FLOOR", [expr])
}

export function power(base: ExpressionNode, exponent: ExpressionNode): ExpressionNode {
  return rawFn("POWER", [base, exponent])
}

export function sqrt(expr: ExpressionNode): ExpressionNode {
  return rawFn("SQRT", [expr])
}

export function ln(expr: ExpressionNode): ExpressionNode {
  return rawFn("LN", [expr])
}

export function log(expr: ExpressionNode): ExpressionNode {
  return rawFn("LOG", [expr])
}

export function exp(expr: ExpressionNode): ExpressionNode {
  return rawFn("EXP", [expr])
}

export function sign(expr: ExpressionNode): ExpressionNode {
  return rawFn("SIGN", [expr])
}

export function pi(): ExpressionNode {
  return rawFn("PI", [])
}

export function degrees(expr: ExpressionNode): ExpressionNode {
  return rawFn("DEGREES", [expr])
}

export function radians(expr: ExpressionNode): ExpressionNode {
  return rawFn("RADIANS", [expr])
}

export function sin(expr: ExpressionNode): ExpressionNode {
  return rawFn("SIN", [expr])
}

export function cos(expr: ExpressionNode): ExpressionNode {
  return rawFn("COS", [expr])
}

export function tan(expr: ExpressionNode): ExpressionNode {
  return rawFn("TAN", [expr])
}

export function now(): ExpressionNode {
  return rawFn("NOW", [])
}

export function currentTimestamp(): ExpressionNode {
  return rawFn("CURRENT_TIMESTAMP", [])
}

export function extract(field: string, expr: ExpressionNode): ExpressionNode {
  const upper = field.toUpperCase()
  if (!EXTRACT_FIELDS.has(upper)) {
    throw new InvalidExpressionError(
      `extract(): unknown field "${field}". Allowed: ${Array.from(EXTRACT_FIELDS).join(", ")}. ` +
        "Reach for sql.unsafe() if your dialect supports a field that isn't catalogued.",
    )
  }
  const exprNode = expr
  const fnNode: FunctionCallNode = {
    type: "function_call",
    name: "EXTRACT",
    args: [exprNode],
    extractField: upper,
  }
  return fnNode
}

export function dateTrunc(unit: string, expr: ExpressionNode): ExpressionNode {
  // Validate the unit looks like a SQL identifier — PG accepts a fixed
  // list (microseconds … millennium) and rejects anything else at
  // execution time, but we keep the rule loose here so PG-version-
  // specific extras still go through. The injection-relevant check is
  // that there's no `'` or `\\` that would break out of the literal.
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(unit)) {
    throw new InvalidExpressionError(
      `dateTrunc(): unit must be a SQL identifier (letters/digits/underscores), got "${unit}".`,
    )
  }
  const exprNode = expr
  return rawFn("DATE_TRUNC", [rawLit(unit.toLowerCase()), exprNode])
}

export function age(end: ExpressionNode, start?: ExpressionNode): ExpressionNode {
  const endNode = end
  const args: ExpressionNode[] = [endNode]
  if (start !== undefined) {
    args.push(start)
  }
  return rawFn("AGE", args)
}

export function nextval(seqName: string): ExpressionNode {
  validateSequenceName(seqName)
  return rawFn("NEXTVAL", [rawLit(seqName)])
}

export function currval(seqName: string): ExpressionNode {
  validateSequenceName(seqName)
  return rawFn("CURRVAL", [rawLit(seqName)])
}

export function setval(seqName: string, value: number, isCalled?: boolean): ExpressionNode {
  validateSequenceName(seqName)
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw new InvalidExpressionError(
      `setval(): value must be a finite integer, got ${String(value)}.`,
    )
  }
  const args: ExpressionNode[] = [rawLit(seqName), rawLit(value)]
  if (isCalled !== undefined) {
    args.push(rawLit(isCalled))
  }
  return rawFn("SETVAL", args)
}

export function jsonValue(
  jsonExpr: ExpressionNode,
  path: string,
  opts?: { returning?: string },
): ExpressionNode {
  const node = jsonExpr
  const fnNode: FunctionCallNode = {
    type: "function_call",
    name: "JSON_VALUE",
    args: [node, rawLit(path)],
  }
  if (opts?.returning !== undefined) {
    fnNode.returningType = opts.returning
  }
  return fnNode
}

export function jsonQuery(
  jsonExpr: ExpressionNode,
  path: string,
  opts?: { returning?: string },
): ExpressionNode {
  const node = jsonExpr
  const fnNode: FunctionCallNode = {
    type: "function_call",
    name: "JSON_QUERY",
    args: [node, rawLit(path)],
  }
  if (opts?.returning !== undefined) {
    fnNode.returningType = opts.returning
  }
  return fnNode
}

export function jsonExists(jsonExpr: ExpressionNode, path: string): ExpressionNode {
  const node = jsonExpr
  return {
    type: "function_call",
    name: "JSON_EXISTS",
    args: [node, rawLit(path)],
  }
}

export function toJson(expr: ExpressionNode): ExpressionNode {
  return rawFn("TO_JSON", [expr])
}

export function arrayContains(arr: ExpressionNode, values: ExpressionNode): ExpressionNode {
  return binOp("@>", arr, values)
}

export function arrayContainedBy(arr: ExpressionNode, values: ExpressionNode): ExpressionNode {
  return binOp("<@", arr, values)
}

export function arrayOverlaps(arr: ExpressionNode, values: ExpressionNode): ExpressionNode {
  return binOp("&&", arr, values)
}

export function arrayAppend(arr: ExpressionNode, element: ExpressionNode): ExpressionNode {
  return rawFn("ARRAY_APPEND", [arr, element])
}

export function arrayPrepend(element: ExpressionNode, arr: ExpressionNode): ExpressionNode {
  return rawFn("ARRAY_PREPEND", [element, arr])
}

export function arrayCat(arr1: ExpressionNode, arr2: ExpressionNode): ExpressionNode {
  return rawFn("ARRAY_CAT", [arr1, arr2])
}

export function arrayLength(arr: ExpressionNode, dim: number = 1): ExpressionNode {
  return rawFn("ARRAY_LENGTH", [arr, rawLit(dim)])
}

export function arrayPositions(arr: ExpressionNode, element: ExpressionNode): ExpressionNode {
  return rawFn("ARRAY_POSITIONS", [arr, element])
}

export function arrayPosition(arr: ExpressionNode, element: ExpressionNode): ExpressionNode {
  return rawFn("ARRAY_POSITION", [arr, element])
}

export function arrayRemove(arr: ExpressionNode, element: ExpressionNode): ExpressionNode {
  return rawFn("ARRAY_REMOVE", [arr, element])
}

export function arrayReplace(
  arr: ExpressionNode,
  find: ExpressionNode,
  replacement: ExpressionNode,
): ExpressionNode {
  return rawFn("ARRAY_REPLACE", [arr, find, replacement])
}

export function arrayToString(
  arr: ExpressionNode,
  separator: ExpressionNode,
  nullString?: ExpressionNode,
): ExpressionNode {
  const args: ExpressionNode[] = [arr, separator]
  if (nullString !== undefined) {
    args.push(nullString)
  }
  return rawFn("ARRAY_TO_STRING", args)
}

export function unnest(arr: ExpressionNode): ExpressionNode {
  return rawFn("UNNEST", [arr])
}

export function tuple(...exprs: ExpressionNode[]): ExpressionNode {
  // `()` is a syntax error across PG / MySQL / SQLite / MSSQL. A single-
  // element tuple emits `(x)` — equivalent to a parenthesized expression
  // and legal, so we allow it.
  assertMinArity("tuple", exprs, 1)
  const node: TupleNode = {
    type: "tuple",
    elements: exprs,
  }
  return node
}

export function textSearch(
  columns: ExpressionNode[],
  query: ExpressionNode,
  options?: { mode?: FullTextSearchMode; language?: string },
): ExpressionNode {
  const node: FullTextSearchNode = {
    type: "full_text_search",
    columns: columns,
    query: query,
    mode: options?.mode,
    language: options?.language,
  }
  return node
}

export function sqlFn(name: string, ...args: ExpressionNode[]): ExpressionNode {
  validateFunctionName(name)
  return rawFn(name, args)
}

export function unsafeSqlFn(name: string, ...args: ExpressionNode[]): ExpressionNode {
  notifyUnsafeUsage("unsafeSqlFn", name)
  return rawFn(name, args)
}

export function mergeAction(): ExpressionNode {
  return rawFn("MERGE_ACTION", [])
}

export function mergeActionMssql(): ExpressionNode {
  return rawFn(MSSQL_ACTION_FUNCTION_NAME, [])
}

export function countDistinct(expr: ExpressionNode): ExpressionNode {
  const node: FunctionCallNode = {
    type: "function_call",
    name: "COUNT",
    args: [expr],
    distinct: true,
  }
  return node
}

export function sumDistinct(expr: ExpressionNode): ExpressionNode {
  const node: FunctionCallNode = {
    type: "function_call",
    name: "SUM",
    args: [expr],
    distinct: true,
  }
  return node
}

export function sum(expr: ExpressionNode): ExpressionNode {
  return rawFn("SUM", [expr])
}

export function avgDistinct(expr: ExpressionNode): ExpressionNode {
  const node: FunctionCallNode = {
    type: "function_call",
    name: "AVG",
    args: [expr],
    distinct: true,
  }
  return node
}

export function avg(expr: ExpressionNode): ExpressionNode {
  return rawFn("AVG", [expr])
}

export function min(expr: ExpressionNode): ExpressionNode {
  return rawFn("MIN", [expr])
}

export function max(expr: ExpressionNode): ExpressionNode {
  return rawFn("MAX", [expr])
}

export function anyValue(expr: ExpressionNode): ExpressionNode {
  return rawFn("ANY_VALUE", [expr])
}

export function groupingOf(...exprs: ExpressionNode[]): ExpressionNode {
  assertMinArity("grouping", exprs, 1)
  return rawFn("GROUPING", exprs)
}

export function jsonAgg(expr: ExpressionNode): ExpressionNode {
  return rawFn("JSON_AGG", [expr])
}

export function percentileCont(fraction: number): ExpressionNode {
  return rawFn("PERCENTILE_CONT", [rawLit(fraction)])
}

export function percentileDisc(fraction: number): ExpressionNode {
  return rawFn("PERCENTILE_DISC", [rawLit(fraction)])
}

export function stddev(expr: ExpressionNode): ExpressionNode {
  return rawFn("STDDEV", [expr])
}

export function stddevSamp(expr: ExpressionNode): ExpressionNode {
  return rawFn("STDDEV_SAMP", [expr])
}

export function stddevPop(expr: ExpressionNode): ExpressionNode {
  return rawFn("STDDEV_POP", [expr])
}

export function variance(expr: ExpressionNode): ExpressionNode {
  return rawFn("VARIANCE", [expr])
}

export function varianceSamp(expr: ExpressionNode): ExpressionNode {
  return rawFn("VAR_SAMP", [expr])
}

export function variancePop(expr: ExpressionNode): ExpressionNode {
  return rawFn("VAR_POP", [expr])
}

export function corr(y: ExpressionNode, x: ExpressionNode): ExpressionNode {
  return rawFn("CORR", [y, x])
}

export function covarPop(y: ExpressionNode, x: ExpressionNode): ExpressionNode {
  return rawFn("COVAR_POP", [y, x])
}

export function covarSamp(y: ExpressionNode, x: ExpressionNode): ExpressionNode {
  return rawFn("COVAR_SAMP", [y, x])
}

export function regrSlope(y: ExpressionNode, x: ExpressionNode): ExpressionNode {
  return rawFn("REGR_SLOPE", [y, x])
}

export function regrIntercept(y: ExpressionNode, x: ExpressionNode): ExpressionNode {
  return rawFn("REGR_INTERCEPT", [y, x])
}

export function bitAnd(expr: ExpressionNode): ExpressionNode {
  return rawFn("BIT_AND", [expr])
}

export function bitOr(expr: ExpressionNode): ExpressionNode {
  return rawFn("BIT_OR", [expr])
}

export function bitXor(expr: ExpressionNode): ExpressionNode {
  return rawFn("BIT_XOR", [expr])
}

export function boolAnd(expr: ExpressionNode): ExpressionNode {
  return rawFn("BOOL_AND", [expr])
}

export function boolOr(expr: ExpressionNode): ExpressionNode {
  return rawFn("BOOL_OR", [expr])
}

export function firstValue(expr: ExpressionNode): ExpressionNode {
  return rawFn("FIRST_VALUE", [expr])
}

export function lastValue(expr: ExpressionNode): ExpressionNode {
  return rawFn("LAST_VALUE", [expr])
}

export function nthValue(expr: ExpressionNode, n: number): ExpressionNode {
  return rawFn("NTH_VALUE", [expr, rawLit(n)])
}

export function regrR2(y: ExpressionNode, x: ExpressionNode): ExpressionNode {
  return rawFn("REGR_R2", [y, x])
}
