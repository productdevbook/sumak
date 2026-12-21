import type { FeatureKey } from "../../src/dialect/features.ts"
import { and, column } from "../../src/query/expression.ts"
import type { Expression } from "../../src/query/expression.ts"
import * as f from "../../src/query/functions.ts"
import { sql } from "../../src/query/sql.ts"
import {
  boolean,
  doublePrecision,
  integer,
  jsonb,
  text,
  timestamp,
} from "../../src/schema/column.ts"
import type { SQLDialect } from "../../src/types.ts"

export type FnShape = "scalar" | "predicate" | "aggregate" | "window"

export interface FnCase {
  readonly id: string
  readonly shape: FnShape
  readonly build: () => Expression<any>
  readonly feature?: FeatureKey
  readonly table?: "fn_rows" | "fn_docs"
  readonly grouped?: boolean
  readonly kind?: "timestamp" | "opaque"
  readonly liveSkip?: readonly SQLDialect[]
}

const s = column<string>("s")
const pad = column<string>("pad")
const n = column<number>("n")
const x = column<number>("x")
const d = column<Date>("d")
const j = column<unknown>("j")
const b = column<boolean>("b")
const tags = column<string[]>("tags")
const v = sql.lit

const scalar = (id: string, build: () => Expression<any>, extra: Partial<FnCase> = {}): FnCase => ({
  id,
  shape: "scalar",
  build,
  ...extra,
})
const aggregate = (
  id: string,
  build: () => Expression<any>,
  extra: Partial<FnCase> = {},
): FnCase => ({ id, shape: "aggregate", build, ...extra })
const predicate = (
  id: string,
  build: () => Expression<any>,
  extra: Partial<FnCase> = {},
): FnCase => ({ id, shape: "predicate", build, ...extra })
const windowed = (
  id: string,
  build: () => Expression<any>,
  extra: Partial<FnCase> = {},
): FnCase => ({ id, shape: "window", build, ...extra })

const stamp: Partial<FnCase> = { kind: "timestamp" }

export const FN_CASES: readonly FnCase[] = [
  scalar("upper", () => f.upper(s)),
  scalar("lower", () => f.lower(s)),
  scalar("concat", () => f.concat(s, v("-"), s)),
  scalar("substring", () => f.substring(s, 2, 3)),
  scalar("substring/no-length", () => f.substring(s, 2)),
  scalar("trim", () => f.trim(pad)),
  scalar("ltrim", () => f.ltrim(pad)),
  scalar("rtrim", () => f.rtrim(pad)),
  scalar("ltrim/chars", () => f.ltrim(s, v("hé")), { feature: "TRIM_CHARS_ARG" }),
  scalar("rtrim/chars", () => f.rtrim(s, v("dl")), { feature: "TRIM_CHARS_ARG" }),
  scalar("length", () => f.length(s)),
  scalar("length/trailing-spaces", () => f.length(pad)),
  scalar("replace", () => f.replace(s, v("l"), v("L"))),
  scalar("position", () => f.position(v("w"), s)),
  scalar("position/missing", () => f.position(v("z"), s)),
  scalar("lpad", () => f.lpad(v("ab"), 5, v("xy")), { feature: "PAD_FNS" }),
  scalar("lpad/cut", () => f.lpad(s, 3, "*"), { feature: "PAD_FNS" }),
  scalar("rpad", () => f.rpad(s, 13, "*"), { feature: "PAD_FNS" }),
  scalar("left", () => f.left(s, 3)),
  scalar("left/zero", () => f.left(s, 0)),
  scalar("right", () => f.right(s, 3)),
  scalar("right/zero", () => f.right(s, 0)),
  scalar("right/longer", () => f.right(v("abc"), 9)),
  scalar("repeat", () => f.repeat(v("ab"), 3), { feature: "REPEAT_FN" }),
  scalar("concatWs", () => f.concatWs("-", v("a"), column<string | null>("nul"), "b")),
  scalar("overlay", () => f.overlay(s, v("***"), 2, 3), { feature: "OVERLAY_FN" }),
  scalar("reverse", () => f.reverse(s), { feature: "REVERSE_FN" }),
  scalar("regexpReplace", () => f.regexpReplace(s, "[aeiou]", "_"), {
    feature: "REGEXP_REPLACE_FN",
  }),
  predicate("regexpLike", () => f.regexpLike(s, "^h"), { feature: "REGEXP_LIKE_FN" }),
  scalar("regexpMatches", () => f.regexpMatches(s, "l+"), { feature: "REGEXP_MATCHES_FN" }),
  scalar("regexpSubstr", () => f.regexpSubstr(s, "w.r"), { feature: "REGEXP_SUBSTR_FN" }),
  scalar("abs", () => f.abs(n)),
  scalar("round", () => f.round(x)),
  scalar("round/precision", () => f.round(n, 1)),
  scalar("round/float", () => f.round(x.add(v(0.123)), 1)),
  scalar("trunc", () => f.trunc(x.mul(v(-1)))),
  scalar("trunc/digits", () => f.trunc(x.add(v(0.128)), 1)),
  scalar("atan2", () => f.atan2(v(1), v(1))),
  predicate("random", () => and(f.random().gte(v(0)), f.random().lt(v(1))), {
    feature: "RANDOM_FN",
  }),
  scalar("ceil", () => f.ceil(x)),
  scalar("floor", () => f.floor(x)),
  scalar("greatest", () => f.greatest(n, v(3), v(-9)), { feature: "GREATEST_LEAST_FNS" }),
  scalar("least", () => f.least(n, v(3), v(-9)), { feature: "GREATEST_LEAST_FNS" }),
  scalar("power", () => f.power(x, v(2))),
  scalar("sqrt", () => f.sqrt(v(16))),
  scalar("ln", () => f.ln(v(1))),
  scalar("log", () => f.log(v(1000))),
  scalar("exp", () => f.exp(v(0))),
  scalar("sign", () => f.sign(n)),
  scalar("pi", () => f.floor(f.pi().mul(v(1000))), { feature: "PI_FN" }),
  scalar("degrees", () => f.degrees(v(0)), { feature: "TRIGONOMETRY_FNS" }),
  scalar("radians", () => f.radians(v(0)), { feature: "TRIGONOMETRY_FNS" }),
  scalar("sin", () => f.sin(v(0)), { feature: "TRIGONOMETRY_FNS" }),
  scalar("cos", () => f.cos(v(0)), { feature: "TRIGONOMETRY_FNS" }),
  scalar("tan", () => f.tan(v(0)), { feature: "TRIGONOMETRY_FNS" }),
  scalar("op.add", () => n.add(v(1))),
  scalar("op.sub", () => n.sub(v(1))),
  scalar("op.mul", () => n.mul(v(2))),
  scalar("op.mod", () => n.mod(v(3))),
  scalar("op.neg", () => n.neg()),
  scalar("coalesce", () => f.coalesce(column<string>("nul"), s)),
  scalar("nullif", () => f.nullif(s, v("abc"))),
  scalar("cast/integer", () => n.cast("integer")),
  scalar("cast/text", () => n.cast("text")),
  scalar("cast/varchar", () => n.cast("varchar(10)")),
  scalar("cast/numeric", () => n.cast("numeric(10, 2)")),
  scalar("cast/double", () => n.cast("double precision")),
  scalar("cast/timestamp", () => v("2024-03-15 10:30:45").cast("timestamp"), stamp),
  scalar("now", () => f.now(), { kind: "opaque" }),
  scalar("currentTimestamp", () => f.currentTimestamp(), { kind: "opaque" }),
  scalar("extract/year", () => f.extract("year", d), { feature: "EXTRACT_FN" }),
  scalar("extract/quarter", () => f.extract("quarter", d)),
  scalar("extract/month", () => f.extract("month", d)),
  scalar("extract/day", () => f.extract("day", d)),
  scalar("extract/hour", () => f.extract("hour", d)),
  scalar("extract/minute", () => f.extract("minute", d)),
  scalar("extract/second", () => f.extract("second", d)),
  scalar("extract/dow", () => f.extract("dow", d)),
  scalar("extract/doy", () => f.extract("doy", d)),
  scalar("extract/week", () => f.extract("week", d)),
  scalar("extract/isodow", () => f.extract("isodow", d)),
  scalar("extract/isoyear", () => f.extract("isoyear", d)),
  scalar("extract/epoch", () => f.extract("epoch", d)),
  scalar("extract/century", () => f.extract("century", d)),
  scalar("dateTrunc/month", () => f.dateTrunc("month", d), { feature: "DATE_TRUNC_FN", ...stamp }),
  scalar("dateTrunc/week", () => f.dateTrunc("week", d), { feature: "DATE_TRUNC_FN", ...stamp }),
  scalar("dateTrunc/decade", () => f.dateTrunc("decade", d), stamp),
  scalar("age", () => f.age(d, d), { feature: "AGE_FN" }),
  scalar("dateDiff/day", () => f.dateDiff("day", d, "2025-01-01 00:00:00")),
  scalar("dateDiff/month", () => f.dateDiff("month", d, "2025-01-01 00:00:00")),
  scalar("dateDiff/month-back", () => f.dateDiff("month", "2025-01-01 00:00:00", d)),
  scalar("dateDiff/year", () => f.dateDiff("year", "2025-01-01 00:00:00", d)),
  scalar("dateDiff/boundary", () =>
    f.dateDiff("month", new Date("2024-02-29T23:59:59.000Z"), new Date("2024-03-01T00:00:00.000Z")),
  ),
  scalar("dateAdd", () => f.dateAdd(d, 2, "day"), stamp),
  scalar("dateSub", () => f.dateSub(d, 2, "month"), stamp),
  scalar("jsonValue", () => f.jsonValue(j, "$.name"), { feature: "JSON_VALUE_FN" }),
  scalar("jsonQuery", () => f.jsonQuery(j, "$.a"), { feature: "JSON_QUERY_FN" }),
  predicate("jsonExists", () => f.jsonExists(j, "$.name"), { feature: "JSON_EXISTS_FN" }),
  predicate("isJson", () => j.isJson(), { feature: "IS_JSON_PREDICATE" }),
  predicate("isJson/negated", () => s.isJson({ negate: true })),
  predicate("isJson/object", () => j.isJson({ kind: "object" }), { feature: "IS_JSON_KIND" }),
  scalar("jsonRef/->", () => j.at("a"), { feature: "JSON_ARROW" }),
  scalar("jsonRef/->>", () => j.text("name"), { feature: "JSON_ARROW" }),
  scalar("jsonRef/#>", () => j.atPath("a.b"), { feature: "JSON_PATH_ARROW" }),
  scalar("jsonRef/#>>", () => j.textPath("a.b"), { feature: "JSON_PATH_ARROW" }),
  scalar("jsonBuildObject", () => f.jsonBuildObject({ k: s, n }), {
    feature: "JSON_BUILD_OBJECT_FN",
  }),
  scalar("toJson", () => f.toJson(s), { feature: "TO_JSON_FN" }),
  scalar("jsonCol.atPath", () => j.atPath("a.b"), {
    feature: "JSON_PATH_ARROW",
  }),
  scalar("jsonCol.textPath", () => j.textPath("a.b"), {
    feature: "JSON_PATH_ARROW",
  }),
  predicate("jsonContains", () => f.jsonContains(j, { a: { b: 1 } }), {
    feature: "JSON_CONTAINS_FN",
  }),
  predicate("jsonContains/expression", () => f.jsonContains(j, j), { feature: "JSON_CONTAINS_FN" }),
  predicate(
    "jsonContainedBy",
    () => f.jsonContainedBy(j, { a: { b: 1, c: 2 }, tags: [2, 1], name: "x" }),
    {
      feature: "JSONB_OPERATORS",
    },
  ),
  predicate("jsonHasKey", () => f.jsonHasKey(j, "name"), { feature: "JSONB_OPERATORS" }),
  predicate("jsonHasAnyKey", () => f.jsonHasAnyKey(j, ["zz", "name"]), {
    feature: "JSONB_OPERATORS",
  }),
  predicate("jsonHasAllKeys", () => f.jsonHasAllKeys(j, ["zz", "name"]), {
    feature: "JSONB_OPERATORS",
  }),
  scalar("jsonConcat", () => f.jsonConcat(j, { name: "y", z: null }), {
    feature: "JSONB_OPERATORS",
  }),
  scalar("jsonDeletePath", () => f.jsonDeletePath(j, ["tags", 0]), { feature: "JSONB_OPERATORS" }),
  scalar("jsonSet", () => f.jsonSet(j, ["a", "b"], null), { feature: "JSONB_OPERATORS" }),
  scalar("jsonSet/create", () => f.jsonSet(j, ["a", "c"], [1], { create: false }), {
    feature: "JSONB_OPERATORS",
  }),
  predicate("textSearch", () => f.textSearch([s], v("hello")), {
    table: "fn_docs",
    liveSkip: ["sqlite", "mssql"],
  }),
  predicate("arrayContains", () => f.arrayContains(tags, tags), { feature: "ARRAY_CONTAINS_OPS" }),
  predicate("arrayContainedBy", () => f.arrayContainedBy(tags, tags), {
    feature: "ARRAY_CONTAINS_OPS",
  }),
  predicate("arrayOverlaps", () => f.arrayOverlaps(tags, tags), { feature: "ARRAY_CONTAINS_OPS" }),
  scalar("arrayLiteral", () => f.array([v(1), v(2)]), { feature: "ARRAY_LITERALS" }),
  scalar("arrayAppend", () => f.arrayAppend(tags, v("c")), { feature: "PG_ARRAY_FNS" }),
  scalar("arrayPrepend", () => f.arrayPrepend(v("c"), tags), { feature: "PG_ARRAY_FNS" }),
  scalar("arrayCat", () => f.arrayCat(tags, tags), { feature: "PG_ARRAY_FNS" }),
  scalar("arrayLength", () => f.arrayLength(tags), { feature: "PG_ARRAY_FNS" }),
  scalar("arrayPositions", () => f.arrayPositions(tags, v("a")), { feature: "PG_ARRAY_FNS" }),
  scalar("arrayPosition", () => f.arrayPosition(tags, v("a")), { feature: "PG_ARRAY_FNS" }),
  scalar("arrayRemove", () => f.arrayRemove(tags, v("a")), { feature: "PG_ARRAY_FNS" }),
  scalar("arrayReplace", () => f.arrayReplace(tags, v("a"), v("z")), { feature: "PG_ARRAY_FNS" }),
  scalar("arrayToString", () => f.arrayToString(tags, v(",")), { feature: "PG_ARRAY_FNS" }),
  scalar("unnest", () => f.unnest(tags), { feature: "PG_ARRAY_FNS" }),
  scalar("nextval", () => f.nextval("fn_seq"), { feature: "SEQUENCE_FNS" }),
  scalar("currval", () => f.currval("fn_seq"), { feature: "SEQUENCE_FNS" }),
  scalar("setval", () => f.setval("fn_seq", 10), { feature: "SEQUENCE_FNS" }),
  aggregate("count", () => f.count()),
  aggregate("count/expr", () => f.count(n)),
  aggregate("countDistinct", () => f.count(s, { distinct: true })),
  aggregate("sum", () => f.sum(n)),
  aggregate("sumDistinct", () => f.sum(n, { distinct: true })),
  aggregate("avg", () => f.avg(n)),
  aggregate("avgDistinct", () => f.avg(n, { distinct: true })),
  aggregate("min", () => f.min(n)),
  aggregate("max", () => f.max(n)),
  aggregate("anyValue", () => f.anyValue(column<number>("id")), {
    feature: "ANY_VALUE_FN",
    grouped: true,
  }),
  aggregate("grouping", () => f.grouping(column<number>("id")), {
    feature: "GROUPING_FN",
    grouped: true,
    liveSkip: ["mysql"],
  }),
  aggregate("stringAgg", () => f.stringAgg(s, ",").orderBy(column("id")), {
    feature: "STRING_AGG",
  }),
  aggregate("stringAgg/desc", () => f.stringAgg(s, ",").orderBy(column("id").desc())),
  aggregate("arrayAgg", () => f.arrayAgg(n), { feature: "ARRAY_AGG" }),
  aggregate("jsonAgg", () => f.jsonAgg(n), { feature: "JSON_AGG_FN" }),
  aggregate("filter", () => f.count().filter(b), { feature: "FILTER_WHERE" }),
  aggregate("percentileCont", () => f.percentileCont(0.5).withinGroup(n), {
    feature: "ORDERED_SET_AGGREGATES",
  }),
  aggregate("percentileDisc", () => f.percentileDisc(0.5).withinGroup(n), {
    feature: "ORDERED_SET_AGGREGATES",
  }),
  aggregate("stddev", () => f.stddev(n), { feature: "STDDEV_FN" }),
  aggregate("stddevSamp", () => f.stddevSamp(n), { feature: "STDDEV_FN" }),
  aggregate("stddevPop", () => f.stddevPop(n), { feature: "STDDEV_FN" }),
  aggregate("variance", () => f.variance(n), { feature: "VARIANCE_FN" }),
  aggregate("varianceSamp", () => f.varianceSamp(n), { feature: "VARIANCE_FN" }),
  aggregate("variancePop", () => f.variancePop(n), { feature: "VARIANCE_FN" }),
  aggregate("corr", () => f.corr(n, x), { feature: "LINEAR_REGRESSION_AGG" }),
  aggregate("covarPop", () => f.covarPop(n, x), { feature: "LINEAR_REGRESSION_AGG" }),
  aggregate("covarSamp", () => f.covarSamp(n, x), { feature: "LINEAR_REGRESSION_AGG" }),
  aggregate("regrSlope", () => f.regrSlope(n, x), { feature: "LINEAR_REGRESSION_AGG" }),
  aggregate("regrIntercept", () => f.regrIntercept(n, x), { feature: "LINEAR_REGRESSION_AGG" }),
  aggregate("regrR2", () => f.regrR2(n, x), { feature: "LINEAR_REGRESSION_AGG" }),
  aggregate("bitAnd", () => f.bitAnd(column<number>("id")), { feature: "BIT_AGGREGATES" }),
  aggregate("bitOr", () => f.bitOr(column<number>("id")), { feature: "BIT_AGGREGATES" }),
  aggregate("bitXor", () => f.bitXor(column<number>("id")), { feature: "BIT_XOR_AGG" }),
  aggregate("boolAnd", () => f.boolAnd(b), { feature: "BOOL_AGGREGATES" }),
  aggregate("boolOr", () => f.boolOr(b), { feature: "BOOL_AGGREGATES" }),
  windowed("rowNumber", () => f.rowNumber().over({ orderBy: [column("id").asc()] })),
  windowed("rank", () => f.rank().over({ orderBy: [column("s").asc()] })),
  windowed("denseRank", () => f.denseRank().over({ orderBy: [column("s").asc()] })),
  windowed("lag", () => f.lag(n, 1).over({ orderBy: [column("id").asc()] })),
  windowed("lead", () => f.lead(n, 1, v(0)).over({ orderBy: [column("id").asc()] })),
  windowed("ntile", () => f.ntile(2).over({ orderBy: [column("id").asc()] })),
  windowed("firstValue", () => f.firstValue(n).over({ orderBy: [column("id").asc()] })),
  windowed("lastValue", () => f.lastValue(n).over({ orderBy: [column("id").asc()] })),
  windowed("nthValue", () => f.nthValue(n, 2).over({ orderBy: [column("id").asc()] }), {
    feature: "NTH_VALUE_FN",
  }),
  windowed(
    "lag/ignoreNulls",
    () =>
      f
        .lag(f.nullif(n, v(4)))
        .ignoreNulls()
        .over({ orderBy: [column("id").asc()] }),
    { feature: "WINDOW_NULL_TREATMENT" },
  ),
  scalar("sqlFn/CURRENT_DATE", () => f.sqlFn("CURRENT_DATE"), { kind: "opaque" }),
  scalar("sqlFn/CURRENT_USER", () => f.sqlFn("CURRENT_USER"), {
    feature: "USER_FNS",
    kind: "opaque",
  }),
  scalar("sqlFn/SESSION_USER", () => f.sqlFn("SESSION_USER"), {
    feature: "USER_FNS",
    kind: "opaque",
  }),
  scalar("sqlFn/SYSTEM_USER", () => f.sqlFn("SYSTEM_USER"), {
    feature: "SYSTEM_USER_FN",
    kind: "opaque",
  }),
  scalar("sqlFn/LOCALTIMESTAMP", () => f.sqlFn("LOCALTIMESTAMP"), {
    feature: "LOCAL_TIME_FNS",
    kind: "opaque",
  }),
  scalar("sql/column", () => sql`upper(${column("s")})`),
  scalar("sql/ref", () => sql`upper(${sql.ref("s")})`),
  scalar("sql/ref-table", () => sql`${sql.ref("s", "fn_rows")}`),
  scalar("sql/value", () => sql`${v("it's")}`),
  scalar("sql/param", () => sql`upper(${"it's"})`),
  scalar("sql/number", () => sql`${sql.lit(7)} + ${column("n")}`),
  scalar("sql/boolean-literal", () => sql`${sql.lit(true)}`),
  scalar("sql/nested-param", () => sql`upper(${sql`lower(${column("s")}) || ${"!"}`})`, {
    table: "fn_rows",
    liveSkip: ["pg", "mysql", "sqlite", "mssql"],
  }),
  scalar(
    "sql/nested",
    () => sql`upper(${sql`substring(lower(${column("s")}), ${sql.lit(2)}, ${sql.lit(3)})`})`,
  ),
]

export const FN_TABLES = {
  fn_rows: {
    id: integer().primaryKey(),
    s: text(),
    pad: text(),
    nul: text(),
    n: integer(),
    x: doublePrecision(),
    d: timestamp(),
    j: jsonb(),
    b: boolean(),
    tags: text(),
  },
  fn_docs: { id: integer().primaryKey(), s: text() },
}

type AnyDb = { selectFrom(table: string): any }

export function compileCase(db: AnyDb, c: FnCase): { sql: string; params: readonly unknown[] } {
  const table = c.table ?? "fn_rows"
  let e: Expression<any> = c.build()
  if (c.shape === "predicate") e = f.case_().when(e, v(1)).else_(v(0)).end()
  if (c.kind === "timestamp") e = e.cast("text")
  let q = db.selectFrom(table).select({ v: e })
  if (c.shape === "scalar") q = q.where((t: any) => t[table].id.eq(1))
  if (c.shape === "window" || c.shape === "predicate") q = q.orderBy("id")
  if (c.grouped) q = q.groupBy("id").orderBy("id")
  return q.toSQL()
}

const ROWS = [
  [
    1,
    "héllo wörld",
    "  pad  ",
    -7,
    2.5,
    "2024-03-15 10:30:45",
    '{"a":{"b":1},"tags":[1,2],"name":"x"}',
    1,
    "a",
  ],
  [2, "abc", "xx", 4, -1.5, "2024-01-01 00:00:00", "{}", 0, ""],
  [3, "abc", "yy", 9, 0.25, "2024-01-02 00:00:00", "{}", 1, ""],
] as const

const quote = (value: string): string => `'${value.replaceAll("'", "''")}'`

const rowValues = (flag: (b: number) => string, tagValue: (t: string) => string): string =>
  ROWS.map(
    (r) =>
      `(${r[0]}, ${quote(r[1])}, ${quote(r[2])}, NULL, ${r[3]}, ${r[4]}, ${quote(r[5])}, ${quote(r[6])}, ${flag(r[7])}, ${tagValue(r[8])})`,
  ).join(", ")

const DOCS = "(1, 'hello world'), (2, 'goodbye moon'), (3, 'hello there')"
const COLUMNS = "(id, s, pad, nul, n, x, d, j, b, tags)"

export const FN_FIXTURES: Record<SQLDialect, readonly string[]> = {
  pg: [
    "DROP TABLE IF EXISTS fn_rows; DROP TABLE IF EXISTS fn_docs; DROP SEQUENCE IF EXISTS fn_seq",
    "CREATE TABLE fn_rows (id int PRIMARY KEY, s text, pad text, nul text, n int, x double precision, d timestamp, j jsonb, b boolean, tags text[])",
    `INSERT INTO fn_rows ${COLUMNS} VALUES ${rowValues(
      (b) => (b ? "true" : "false"),
      (t) => (t ? `'{${t}}'` : "'{}'"),
    )}`,
    "CREATE TABLE fn_docs (id int PRIMARY KEY, s text)",
    `INSERT INTO fn_docs VALUES ${DOCS}`,
    "CREATE SEQUENCE fn_seq",
  ],
  sqlite: [
    "DROP TABLE IF EXISTS fn_rows",
    "DROP TABLE IF EXISTS fn_docs",
    "CREATE TABLE fn_rows (id integer PRIMARY KEY, s text, pad text, nul text, n integer, x real, d text, j text, b integer, tags text)",
    `INSERT INTO fn_rows ${COLUMNS} VALUES ${rowValues(String, quote)}`,
    "CREATE VIRTUAL TABLE fn_docs USING fts5(id UNINDEXED, s)",
    `INSERT INTO fn_docs VALUES ${DOCS}`,
  ],
  mysql: [
    "DROP TABLE IF EXISTS fn_rows",
    "DROP TABLE IF EXISTS fn_docs",
    "CREATE TABLE fn_rows (id int PRIMARY KEY, s varchar(100), pad varchar(100), nul varchar(100), n int, x double, d datetime, j json, b boolean, tags text) DEFAULT CHARSET utf8mb4",
    `INSERT INTO fn_rows ${COLUMNS} VALUES ${rowValues(String, quote)}`,
    "CREATE TABLE fn_docs (id int PRIMARY KEY, s varchar(200), FULLTEXT (s)) DEFAULT CHARSET utf8mb4",
    `INSERT INTO fn_docs VALUES ${DOCS}`,
  ],
  mssql: [
    "IF OBJECT_ID('fn_rows') IS NOT NULL DROP TABLE fn_rows",
    "IF OBJECT_ID('fn_docs') IS NOT NULL DROP TABLE fn_docs",
    "CREATE TABLE fn_rows (id int PRIMARY KEY, s nvarchar(100), pad nvarchar(100), nul nvarchar(100), n int, x float, d datetime2, j nvarchar(max), b bit, tags nvarchar(100))",
    `INSERT INTO fn_rows ${COLUMNS} VALUES ${rowValues(String, (t) => `N'${t}'`).replaceAll("'héllo wörld'", "N'héllo wörld'")}`,
    "CREATE TABLE fn_docs (id int PRIMARY KEY, s nvarchar(200))",
    `INSERT INTO fn_docs VALUES ${DOCS}`,
  ],
}

export function normalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === "bigint") return Number(value)
  if (typeof value === "boolean") return value ? 1 : 0
  if (typeof value === "number") return Number(value.toFixed(9))
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map(normalizeValue)
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, x]) => [k, normalizeValue(x)]),
    )
  }
  const text = String(value)
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(Number(text).toFixed(9))
  if (/^[{[]/.test(text)) {
    try {
      return normalizeValue(JSON.parse(text))
    } catch {
      return text
    }
  }
  return text
}

export function normalizeRows(c: FnCase, rows: readonly Record<string, unknown>[]): unknown[] {
  return rows.map((r) => {
    const value = normalizeValue(Object.values(r)[0])
    return c.kind === "timestamp" && typeof value === "string"
      ? value.slice(0, 19).replace("T", " ")
      : value
  })
}
