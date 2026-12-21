import { column } from "../../src/query/expression.ts"
import type { Expression } from "../../src/query/expression.ts"
import * as f from "../../src/query/functions.ts"
import type { SQLDialect } from "../../src/types.ts"
import { roots } from "./functions-fixture.ts"
import type { SUPPORT } from "./functions-support.ts"

const tags = column<string[]>("tags")
const tagsN = column<string[] | null>("tags")

const embedding = column<number[] | null>("embedding")

type Call = (e: any, dialect: SQLDialect) => Expression<any>

export const CALLS: Record<keyof typeof SUPPORT, Call> = {
  coalesce: (e) => f.coalesce(e.label, "none"),
  nullif: (e) => f.nullif(e.score, 0),
  greatest: (e) => f.greatest(e.score, e.points, 10),
  least: (e) => f.least(e.score, e.points, 10),
  count: (e) => f.count(e.id),
  sum: (e) => f.sum(e.points),
  avg: (e) => f.avg(e.points),
  min: (e) => f.min(e.points),
  max: (e) => f.max(e.points),
  anyValue: (e) => f.anyValue(e.name),
  stringAgg: (e) => f.stringAgg(e.name, ","),
  arrayAgg: (e) => f.arrayAgg(e.name),
  jsonAgg: (e) => f.jsonAgg(e.name),
  percentileCont: (e) => f.percentileCont(0.5).withinGroup(e.points.asc()),
  percentileDisc: (e) => f.percentileDisc(0.5).withinGroup(e.points.asc()),
  stddev: (e) => f.stddev(e.points),
  stddevSamp: (e) => f.stddevSamp(e.points),
  stddevPop: (e) => f.stddevPop(e.points),
  variance: (e) => f.variance(e.points),
  varianceSamp: (e) => f.varianceSamp(e.points),
  variancePop: (e) => f.variancePop(e.points),
  corr: (e) => f.corr(e.points, e.score),
  covarPop: (e) => f.covarPop(e.points, e.score),
  covarSamp: (e) => f.covarSamp(e.points, e.score),
  regrSlope: (e) => f.regrSlope(e.points, e.score),
  regrIntercept: (e) => f.regrIntercept(e.points, e.score),
  regrR2: (e) => f.regrR2(e.points, e.score),
  bitAnd: (e) => f.bitAnd(e.points),
  bitOr: (e) => f.bitOr(e.points),
  bitXor: (e) => f.bitXor(e.points),
  boolAnd: (e) => f.boolAnd(e.active),
  boolOr: (e) => f.boolOr(e.active),
  rowNumber: (e) => f.rowNumber().over({ orderBy: [e.points.asc()] }),
  rank: (e) => f.rank().over({ orderBy: [e.points.asc()] }),
  denseRank: (e) => f.denseRank().over({ orderBy: [e.points.asc()] }),
  ntile: (e) => f.ntile(4).over({ orderBy: [e.points.asc()] }),
  lag: (e) => f.lag(e.points).over({ orderBy: [e.id.asc()] }),
  lead: (e) => f.lead(e.points).over({ orderBy: [e.id.asc()] }),
  firstValue: (e) => f.firstValue(e.points).over({ orderBy: [e.id.asc()] }),
  lastValue: (e) => f.lastValue(e.points).over({ orderBy: [e.id.asc()] }),
  nthValue: (e) => f.nthValue(e.points, 2).over({ orderBy: [e.id.asc()] }),
  upper: (e) => f.upper(e.name),
  lower: (e) => f.lower(e.name),
  concat: (e) => f.concat(e.name, e.label, "x"),
  substring: (e) => f.substring(e.name, 2, 3),
  trim: (e) => f.trim(e.name),
  ltrim: (e) => f.ltrim(e.name),
  rtrim: (e) => f.rtrim(e.name),
  length: (e) => f.length(e.name),
  replace: (e) => f.replace(e.name, "a", "b"),
  position: (e) => f.position("a", e.name),
  lpad: (e) => f.lpad(e.name, 5, "*"),
  rpad: (e) => f.rpad(e.name, 5, "*"),
  left: (e) => f.left(e.name, 2),
  right: (e) => f.right(e.name, 2),
  repeat: (e) => f.repeat(e.name, 2),
  concatWs: (e) => f.concatWs("-", e.name, e.label),
  overlay: (e) => f.overlay(e.name, "x", 2, 1),
  reverse: (e) => f.reverse(e.name),
  regexpReplace: (e) => f.regexpReplace(e.name, "a+", "b"),
  regexpLike: (e) => f.regexpLike(e.name, "a+"),
  regexpMatches: (e) => f.regexpMatches(e.name, "[a-z]+", "g"),
  regexpSubstr: (e) => f.regexpSubstr(e.name, "[a-z]+"),
  abs: (e) => f.abs(e.points),
  round: (e) => f.round(e.points, 2),
  trunc: (e) => f.trunc(e.points),
  ceil: (e) => f.ceil(e.points),
  floor: (e) => f.floor(e.points),
  power: (e) => f.power(e.points, 2),
  sqrt: (e) => f.sqrt(e.points),
  ln: (e) => f.ln(e.points),
  log: (e) => f.log(e.points),
  exp: (e) => f.exp(e.points),
  sign: (e) => f.sign(e.points),
  pi: () => f.pi(),
  degrees: (e) => f.degrees(e.points),
  radians: (e) => f.radians(e.points),
  sin: (e) => f.sin(e.points),
  cos: (e) => f.cos(e.points),
  tan: (e) => f.tan(e.points),
  atan2: (e) => f.atan2(e.points, 1),
  random: () => f.random(),
  now: () => f.now(),
  currentTimestamp: () => f.currentTimestamp(),
  extract: (e) => f.extract("year", e.at),
  dateTrunc: (e) => f.dateTrunc("day", e.at),
  age: (e) => f.age(e.at),
  dateAdd: (e) => f.dateAdd(e.at, 3, "day"),
  dateSub: (e) => f.dateSub(e.at, 3, "day"),
  dateDiff: (e) => f.dateDiff("day", e.at, f.now()),
  nextval: () => f.nextval("events_id_seq"),
  currval: () => f.currval("events_id_seq"),
  setval: () => f.setval("events_id_seq", 10, true),
  jsonValue: (e) => f.jsonValue(e.doc, "$.name"),
  jsonQuery: (e) => f.jsonQuery(e.doc, "$.tags"),
  jsonExists: (e) => f.jsonExists(e.doc, "$.name"),
  toJson: (e) => f.toJson(e.name),
  jsonBuildObject: (e) => f.jsonBuildObject({ id: e.id, name: e.name }),
  jsonContains: (e) => f.jsonContains(e.doc, { a: 1 }),
  jsonContainedBy: (e) => f.jsonContainedBy(e.doc, { a: 1 }),
  jsonHasKey: (e) => f.jsonHasKey(e.doc, "a"),
  jsonHasAnyKey: (e) => f.jsonHasAnyKey(e.doc, ["a"]),
  jsonHasAllKeys: (e) => f.jsonHasAllKeys(e.doc, ["a"]),
  jsonConcat: (e) => f.jsonConcat(e.doc, { a: 1 }),
  jsonDeletePath: (e) => f.jsonDeletePath(e.doc, ["a"]),
  jsonSet: (e) => f.jsonSet(e.doc, ["a"], 1),
  l2Distance: () => f.l2Distance(embedding, [1, 2]),
  cosineDistance: () => f.cosineDistance(embedding, [1, 2]),
  negativeInnerProduct: () => f.negativeInnerProduct(embedding, [1, 2]),
  l1Distance: () => f.l1Distance(embedding, [1, 2]),
  array: () => f.array([1, 2, 3]),
  arrayContains: () => f.arrayContains(tags, tags),
  arrayContainedBy: () => f.arrayContainedBy(tags, tags),
  arrayOverlaps: () => f.arrayOverlaps(tags, tags),
  arrayAppend: () => f.arrayAppend(tagsN, "x"),
  arrayPrepend: () => f.arrayPrepend("x", tagsN),
  arrayCat: () => f.arrayCat(tagsN, tagsN),
  arrayLength: () => f.arrayLength(tagsN, 1),
  arrayPositions: () => f.arrayPositions(tagsN, "x"),
  arrayPosition: () => f.arrayPosition(tagsN, "x"),
  arrayRemove: () => f.arrayRemove(tagsN, "x"),
  arrayReplace: () => f.arrayReplace(tagsN, "x", "y"),
  arrayToString: () => f.arrayToString(tagsN, ","),
  unnest: () => f.unnest(tags),
  anyOf: (e) => e.points.eq(f.anyOf(roots.pg.selectFrom("items").select("price"))),
  allOf: (e) => e.points.gt(f.allOf(roots.pg.selectFrom("items").select("price"))),
  groupingSets: (e) => f.groupingSets([[e.id], [e.name]]),
  cube: (e) => f.cube(e.id, e.name),
  rollup: (e) => f.rollup(e.id, e.name),
  grouping: (e) => f.grouping(e.id),
  tuple: (e) => f.tuple(e.id, e.name).eq(f.tuple(e.points, e.label) as any),
  textSearch: (e) => f.textSearch([e.name, e.label], "sql"),
  textRank: (e) => f.textRank(f.textSearch([e.name], "sql")),
  highlight: (e, dialect) =>
    dialect === "sqlite"
      ? f.highlight(f.textSearch([e.name], "sql"), { column: 0, start: "[", stop: "]" })
      : f.highlight(e.name, f.textSearch([e.name], "sql"), { start: "[", stop: "]" }),
  sqlFn: (e) => f.sqlFn("abs", e.points),
  unsafeSqlFn: (e) => f.unsafeSqlFn("abs", e.points),
  mergeAction: () => f.mergeAction(),
  mergeActionMssql: () => f.mergeActionMssql(),
}

const GROUP_BY_ONLY = ["groupingSets", "cube", "rollup"]

export function compiles(name: keyof typeof CALLS, dialect: SQLDialect): boolean {
  try {
    const events = roots[dialect].selectFrom("events")
    if (GROUP_BY_ONLY.includes(name)) {
      events
        .select("id")
        .groupBy(({ events: e }) => CALLS[name](e, dialect))
        .toSQL()
    } else {
      events.select(({ events: e }) => ({ x: CALLS[name](e, dialect) })).toSQL()
    }
    return true
  } catch (error) {
    if (error instanceof Error && error.name === "UnsupportedDialectFeatureError") return false
    throw error
  }
}
