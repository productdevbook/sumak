import { typedCol } from "../../src/ast/typed-expression.ts"
import type { Expression } from "../../src/ast/typed-expression.ts"
import * as agg from "../../src/builder/aggregate.ts"
import * as eb from "../../src/builder/eb.ts"
import { jsonCol } from "../../src/builder/json-optics.ts"
import { sql } from "../../src/builder/sql.ts"
import type { FeatureKey } from "../../src/dialect/features.ts"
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

const s = typedCol<string>("s")
const pad = typedCol<string>("pad")
const n = typedCol<number>("n")
const x = typedCol<number>("x")
const d = typedCol<Date>("d")
const j = typedCol<unknown>("j")
const b = typedCol<boolean>("b")
const tags = typedCol<string[]>("tags")
const v = eb.val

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
  scalar("upper", () => eb.upper(s)),
  scalar("lower", () => eb.lower(s)),
  scalar("concat", () => eb.concat(s, v("-"), s)),
  scalar("substring", () => eb.substring(s, 2, 3)),
  scalar("substring/no-length", () => eb.substring(s, 2)),
  scalar("trim", () => eb.trim(pad)),
  scalar("ltrim", () => eb.ltrim(pad)),
  scalar("rtrim", () => eb.rtrim(pad)),
  scalar("ltrim/chars", () => eb.ltrim(s, v("hé")), { feature: "TRIM_CHARS_ARG" }),
  scalar("rtrim/chars", () => eb.rtrim(s, v("dl")), { feature: "TRIM_CHARS_ARG" }),
  scalar("length", () => eb.length(s)),
  scalar("length/trailing-spaces", () => eb.length(pad)),
  scalar("replace", () => eb.replace(s, v("l"), v("L"))),
  scalar("position", () => eb.position(v("w"), s)),
  scalar("position/missing", () => eb.position(v("z"), s)),
  scalar("overlay", () => eb.overlay(s, v("***"), 2, 3), { feature: "OVERLAY_FN" }),
  scalar("reverse", () => eb.reverse(s), { feature: "REVERSE_FN" }),
  scalar("regexpReplace", () => eb.regexpReplace(s, "[aeiou]", "_"), {
    feature: "REGEXP_REPLACE_FN",
  }),
  predicate("regexpLike", () => eb.regexpLike(s, "^h"), { feature: "REGEXP_LIKE_FN" }),
  scalar("regexpMatches", () => eb.regexpMatches(s, "l+"), { feature: "REGEXP_MATCHES_FN" }),
  scalar("regexpSubstr", () => eb.regexpSubstr(s, "w.r"), { feature: "REGEXP_SUBSTR_FN" }),
  scalar("abs", () => eb.abs(n)),
  scalar("round", () => eb.round(x)),
  scalar("round/precision", () => eb.round(n, 1)),
  scalar("ceil", () => eb.ceil(x)),
  scalar("floor", () => eb.floor(x)),
  scalar("greatest", () => eb.greatest(n, v(3), v(-9))),
  scalar("least", () => eb.least(n, v(3), v(-9))),
  scalar("power", () => eb.power(x, v(2))),
  scalar("sqrt", () => eb.sqrt(v(16))),
  scalar("ln", () => eb.ln(v(1))),
  scalar("log", () => eb.log(v(1000))),
  scalar("exp", () => eb.exp(v(0))),
  scalar("sign", () => eb.sign(n)),
  scalar("pi", () => eb.floor(eb.mul(eb.pi(), v(1000))), { feature: "PI_FN" }),
  scalar("degrees", () => eb.degrees(v(0)), { feature: "TRIGONOMETRY_FNS" }),
  scalar("radians", () => eb.radians(v(0)), { feature: "TRIGONOMETRY_FNS" }),
  scalar("sin", () => eb.sin(v(0)), { feature: "TRIGONOMETRY_FNS" }),
  scalar("cos", () => eb.cos(v(0)), { feature: "TRIGONOMETRY_FNS" }),
  scalar("tan", () => eb.tan(v(0)), { feature: "TRIGONOMETRY_FNS" }),
  scalar("op.add", () => eb.add(n, v(1))),
  scalar("op.sub", () => eb.sub(n, v(1))),
  scalar("op.mul", () => eb.mul(n, v(2))),
  scalar("op.mod", () => eb.mod(n, v(3))),
  scalar("op.neg", () => eb.neg(n)),
  scalar("coalesce", () => eb.coalesce(typedCol<string>("nul"), s)),
  scalar("nullif", () => eb.nullif(s, v("abc"))),
  scalar("cast/integer", () => eb.cast(n, "integer")),
  scalar("cast/text", () => eb.cast(n, "text")),
  scalar("cast/varchar", () => eb.cast(n, "varchar(10)")),
  scalar("cast/numeric", () => eb.cast(n, "numeric(10, 2)")),
  scalar("cast/double", () => eb.cast(n, "double precision")),
  scalar("cast/timestamp", () => eb.cast(v("2024-03-15 10:30:45"), "timestamp"), stamp),
  scalar("now", () => eb.now(), { kind: "opaque" }),
  scalar("currentTimestamp", () => eb.currentTimestamp(), { kind: "opaque" }),
  scalar("extract/year", () => eb.extract("year", d), { feature: "EXTRACT_FN" }),
  scalar("extract/quarter", () => eb.extract("quarter", d)),
  scalar("extract/month", () => eb.extract("month", d)),
  scalar("extract/day", () => eb.extract("day", d)),
  scalar("extract/hour", () => eb.extract("hour", d)),
  scalar("extract/minute", () => eb.extract("minute", d)),
  scalar("extract/second", () => eb.extract("second", d)),
  scalar("extract/dow", () => eb.extract("dow", d)),
  scalar("extract/doy", () => eb.extract("doy", d)),
  scalar("extract/week", () => eb.extract("week", d)),
  scalar("extract/isodow", () => eb.extract("isodow", d)),
  scalar("extract/isoyear", () => eb.extract("isoyear", d)),
  scalar("extract/epoch", () => eb.extract("epoch", d)),
  scalar("extract/century", () => eb.extract("century", d)),
  scalar("dateTrunc/month", () => eb.dateTrunc("month", d), { feature: "DATE_TRUNC_FN", ...stamp }),
  scalar("dateTrunc/week", () => eb.dateTrunc("week", d), stamp),
  scalar("dateTrunc/decade", () => eb.dateTrunc("decade", d), stamp),
  scalar("age", () => eb.age(d, d), { feature: "AGE_FN" }),
  scalar("dateAdd", () => eb.dateAdd(d, 2, "day"), stamp),
  scalar("dateSub", () => eb.dateSub(d, 2, "month"), stamp),
  scalar("jsonValue", () => eb.jsonValue(j, "$.name"), { feature: "JSON_VALUE_FN" }),
  scalar("jsonQuery", () => eb.jsonQuery(j, "$.a"), { feature: "JSON_QUERY_FN" }),
  predicate("jsonExists", () => eb.jsonExists(j, "$.name"), { feature: "JSON_EXISTS_FN" }),
  predicate("isJson", () => eb.isJson(j), { feature: "IS_JSON_PREDICATE" }),
  predicate("isJson/negated", () => eb.isJson(s, { negate: true })),
  predicate("isJson/object", () => eb.isJson(j, { kind: "object" }), { feature: "IS_JSON_KIND" }),
  scalar("jsonRef/->", () => eb.jsonRef(j, "a", "->"), { feature: "JSON_ARROW" }),
  scalar("jsonRef/->>", () => eb.jsonRef(j, "name", "->>"), { feature: "JSON_ARROW" }),
  scalar("jsonRef/#>", () => eb.jsonRef(j, "a.b", "#>"), { feature: "JSON_PATH_ARROW" }),
  scalar("jsonRef/#>>", () => eb.jsonRef(j, "a.b", "#>>"), { feature: "JSON_PATH_ARROW" }),
  scalar("jsonBuildObject", () => eb.jsonBuildObject(["k", s], ["n", n]), {
    feature: "JSON_BUILD_OBJECT_FN",
  }),
  scalar("toJson", () => eb.toJson(s), { feature: "TO_JSON_FN" }),
  scalar("jsonCol.atPath", () => jsonCol("j").atPath("a.b").toExpression(), {
    feature: "JSON_PATH_ARROW",
  }),
  scalar("jsonCol.textPath", () => jsonCol("j").textPath("a.b").toExpression(), {
    feature: "JSON_PATH_ARROW",
  }),
  predicate("textSearch", () => eb.textSearch([s], v("hello")), {
    table: "fn_docs",
    liveSkip: ["sqlite", "mssql"],
  }),
  predicate("arrayContains", () => eb.arrayContains(tags, tags), { feature: "ARRAY_CONTAINS_OPS" }),
  predicate("arrayContainedBy", () => eb.arrayContainedBy(tags, tags), {
    feature: "ARRAY_CONTAINS_OPS",
  }),
  predicate("arrayOverlaps", () => eb.arrayOverlaps(tags, tags), { feature: "ARRAY_CONTAINS_OPS" }),
  scalar("arrayLiteral", () => eb.arrayLiteral([v(1), v(2)]), { feature: "ARRAY_LITERALS" }),
  scalar("arrayAppend", () => eb.arrayAppend(tags, v("c")), { feature: "PG_ARRAY_FNS" }),
  scalar("arrayPrepend", () => eb.arrayPrepend(v("c"), tags), { feature: "PG_ARRAY_FNS" }),
  scalar("arrayCat", () => eb.arrayCat(tags, tags), { feature: "PG_ARRAY_FNS" }),
  scalar("arrayLength", () => eb.arrayLength(tags), { feature: "PG_ARRAY_FNS" }),
  scalar("arrayPositions", () => eb.arrayPositions(tags, v("a")), { feature: "PG_ARRAY_FNS" }),
  scalar("arrayPosition", () => eb.arrayPosition(tags, v("a")), { feature: "PG_ARRAY_FNS" }),
  scalar("arrayRemove", () => eb.arrayRemove(tags, v("a")), { feature: "PG_ARRAY_FNS" }),
  scalar("arrayReplace", () => eb.arrayReplace(tags, v("a"), v("z")), { feature: "PG_ARRAY_FNS" }),
  scalar("arrayToString", () => eb.arrayToString(tags, v(",")), { feature: "PG_ARRAY_FNS" }),
  scalar("unnest", () => eb.unnest(tags), { feature: "PG_ARRAY_FNS" }),
  scalar("nextval", () => eb.nextval("fn_seq"), { feature: "SEQUENCE_FNS" }),
  scalar("currval", () => eb.currval("fn_seq"), { feature: "SEQUENCE_FNS" }),
  scalar("setval", () => eb.setval("fn_seq", 10), { feature: "SEQUENCE_FNS" }),
  aggregate("count", () => agg.count()),
  aggregate("count/expr", () => agg.count(n)),
  aggregate("countDistinct", () => agg.countDistinct(s)),
  aggregate("sum", () => agg.sum(n)),
  aggregate("sumDistinct", () => agg.sumDistinct(n)),
  aggregate("avg", () => agg.avg(n)),
  aggregate("avgDistinct", () => agg.avgDistinct(n)),
  aggregate("min", () => agg.min(n)),
  aggregate("max", () => agg.max(n)),
  aggregate("anyValue", () => agg.anyValue(typedCol<number>("id")), {
    feature: "ANY_VALUE_FN",
    grouped: true,
  }),
  aggregate("stringAgg", () => agg.stringAgg(s, ",", [{ expr: typedCol("id") }]), {
    feature: "STRING_AGG",
  }),
  aggregate("stringAgg/desc", () =>
    agg.aggOrderBy(agg.stringAgg(s, ","), [{ expr: typedCol("id"), direction: "DESC" }]),
  ),
  aggregate("arrayAgg", () => agg.arrayAgg(n), { feature: "ARRAY_AGG" }),
  aggregate("jsonAgg", () => agg.jsonAgg(n), { feature: "JSON_AGG_FN" }),
  aggregate("filter", () => agg.filter(agg.count(), b), { feature: "FILTER_WHERE" }),
  aggregate("percentileCont", () => agg.withinGroup(agg.percentileCont(0.5), [{ expr: n }]), {
    feature: "ORDERED_SET_AGGREGATES",
  }),
  aggregate("percentileDisc", () => agg.withinGroup(agg.percentileDisc(0.5), [{ expr: n }]), {
    feature: "ORDERED_SET_AGGREGATES",
  }),
  aggregate("stddev", () => agg.stddev(n), { feature: "STDDEV_FN" }),
  aggregate("stddevSamp", () => agg.stddevSamp(n), { feature: "STDDEV_FN" }),
  aggregate("stddevPop", () => agg.stddevPop(n), { feature: "STDDEV_FN" }),
  aggregate("variance", () => agg.variance(n), { feature: "VARIANCE_FN" }),
  aggregate("varianceSamp", () => agg.varianceSamp(n), { feature: "VARIANCE_FN" }),
  aggregate("variancePop", () => agg.variancePop(n), { feature: "VARIANCE_FN" }),
  aggregate("corr", () => agg.corr(n, x), { feature: "LINEAR_REGRESSION_AGG" }),
  aggregate("covarPop", () => agg.covarPop(n, x), { feature: "LINEAR_REGRESSION_AGG" }),
  aggregate("covarSamp", () => agg.covarSamp(n, x), { feature: "LINEAR_REGRESSION_AGG" }),
  aggregate("regrSlope", () => agg.regrSlope(n, x), { feature: "LINEAR_REGRESSION_AGG" }),
  aggregate("regrIntercept", () => agg.regrIntercept(n, x), { feature: "LINEAR_REGRESSION_AGG" }),
  aggregate("regrR2", () => agg.regrR2(n, x), { feature: "LINEAR_REGRESSION_AGG" }),
  aggregate("bitAnd", () => agg.bitAnd(typedCol<number>("id")), { feature: "BIT_AGGREGATES" }),
  aggregate("bitOr", () => agg.bitOr(typedCol<number>("id")), { feature: "BIT_AGGREGATES" }),
  aggregate("bitXor", () => agg.bitXor(typedCol<number>("id")), { feature: "BIT_XOR_AGG" }),
  aggregate("boolAnd", () => agg.boolAnd(b), { feature: "BOOL_AGGREGATES" }),
  aggregate("boolOr", () => agg.boolOr(b), { feature: "BOOL_AGGREGATES" }),
  windowed("rowNumber", () => eb.over(eb.rowNumber(), (w) => w.orderBy("id"))),
  windowed("rank", () => eb.over(eb.rank(), (w) => w.orderBy("s"))),
  windowed("denseRank", () => eb.over(eb.denseRank(), (w) => w.orderBy("s"))),
  windowed("lag", () => eb.over(eb.lag(n, 1), (w) => w.orderBy("id"))),
  windowed("lead", () => eb.over(eb.lead(n, 1, v(0)), (w) => w.orderBy("id"))),
  windowed("ntile", () => eb.over(eb.ntile(2), (w) => w.orderBy("id"))),
  windowed("firstValue", () => eb.over(agg.firstValue(n), (w) => w.orderBy("id"))),
  windowed("lastValue", () => eb.over(agg.lastValue(n), (w) => w.orderBy("id"))),
  windowed("nthValue", () => eb.over(agg.nthValue(n, 2), (w) => w.orderBy("id")), {
    feature: "NTH_VALUE_FN",
  }),
  scalar("sqlFn/CURRENT_DATE", () => eb.sqlFn("CURRENT_DATE"), { kind: "opaque" }),
  scalar("sqlFn/CURRENT_USER", () => eb.sqlFn("CURRENT_USER"), {
    feature: "USER_FNS",
    kind: "opaque",
  }),
  scalar("sqlFn/SESSION_USER", () => eb.sqlFn("SESSION_USER"), {
    feature: "USER_FNS",
    kind: "opaque",
  }),
  scalar("sqlFn/LOCALTIMESTAMP", () => eb.sqlFn("LOCALTIMESTAMP"), {
    feature: "LOCAL_TIME_FNS",
    kind: "opaque",
  }),
  scalar("sql/column", () => sql`upper(${typedCol("s")})`),
  scalar("sql/ref", () => sql`upper(${sql.ref("s")})`),
  scalar("sql/ref-table", () => sql`${sql.ref("s", "fn_rows")}`),
  scalar("sql/value", () => sql`${eb.val("it's")}`),
  scalar("sql/param", () => sql`upper(${"it's"})`),
  scalar("sql/number", () => sql`${sql.lit(7)} + ${typedCol("n")}`),
  scalar("sql/boolean-literal", () => sql`${sql.lit(true)}`),
  scalar("sql/nested-param", () => sql`upper(${sql`lower(${typedCol("s")}) || ${"!"}`})`, {
    table: "fn_rows",
    liveSkip: ["pg", "mysql", "sqlite", "mssql"],
  }),
  scalar(
    "sql/nested",
    () => sql`upper(${sql`substring(lower(${typedCol("s")}), ${sql.lit(2)}, ${sql.lit(3)})`})`,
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

type AnyDb = {
  selectFrom(table: string): any
  printer(): unknown
}

export function compileCase(db: AnyDb, c: FnCase): { sql: string; params: readonly unknown[] } {
  let e: Expression<any> = c.build()
  if (c.shape === "predicate") e = eb.case_().when(e, v(1)).else_(v(0)).end()
  if (c.kind === "timestamp") e = eb.cast(e, "text")
  let q = db.selectFrom(c.table ?? "fn_rows").select({ v: e })
  if (c.shape === "scalar") q = q.where(({ id }: any) => id.eq(1))
  if (c.shape === "window" || c.shape === "predicate") q = q.orderBy("id")
  if (c.grouped) q = q.groupBy("id").orderBy("id")
  return q.compile(db.printer())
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
