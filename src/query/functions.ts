import { param as rawParam } from "../ast/expression.ts"
import * as nodes from "../ast/function-nodes.ts"
import type { DateIntervalUnit } from "../ast/function-nodes.ts"
import type { ExpressionNode, FullTextSearchMode } from "../ast/nodes.ts"
import { Bound } from "../utils/bind.ts"
import { Expression, expressionNode, isExpressionValue, scalar } from "./expression.ts"
import type { ExpressionLike, RowSource, SingleColumn } from "./expression.ts"

type Widen<A> = A extends string
  ? string
  : A extends number
    ? number
    : A extends boolean
      ? boolean
      : A

/** An expression of type T, or a plain value that is bound as a parameter. */
export type Arg<T> = T | ExpressionLike<T>

/** The value type of an argument: what an expression holds, or the widened type of a plain value. */
export type Of<A> = A extends ExpressionLike<infer V> ? V : Widen<A>

/** R, plus null when the argument can be null: SQL functions return NULL for a NULL input. */
export type Maybe<A, R> = null extends Of<A> ? R | null : R

type Str = string | null
type Num = number | null
type Time = Date | string | null
type Element<V> = NonNullable<V> extends readonly (infer E)[] ? E : never

function node(value: unknown): ExpressionNode {
  if (isExpressionValue(value)) return value.node
  return Object.freeze(rawParam(0, Array.isArray(value) ? new Bound("array", value) : value))
}

function wrap<R>(expression: ExpressionNode): Expression<R> {
  return new Expression<R>(expression)
}

// ── Conditional ───────────────────────────────────────────────────────────

type CoalesceResult<A extends readonly unknown[]> = true extends {
  [I in keyof A]: null extends Of<A[I]> ? false : true
}[number]
  ? NonNullable<Of<A[number]>>
  : Of<A[number]>

/** The first argument that is not NULL. The result is not null as soon as one argument cannot be. */
export function coalesce<const A extends readonly [Arg<unknown>, ...Arg<unknown>[]]>(
  ...args: A
): Expression<CoalesceResult<A>> {
  return wrap(nodes.coalesce(...args.map(node)))
}

/** NULL when the two are equal, else the first. */
export function nullif<A extends Arg<unknown>>(a: A, b: Arg<Of<A>>): Expression<Of<A> | null> {
  return wrap(nodes.nullif(node(a), node(b)))
}

/** The largest argument. Null if any argument can be null, because MySQL returns NULL for one NULL. */
export function greatest<const A extends readonly [Arg<unknown>, Arg<unknown>, ...Arg<unknown>[]]>(
  ...args: A
): Expression<Maybe<A[number], Of<A[number]> & {}>> {
  return wrap(nodes.greatest(...args.map(node)))
}

export function least<const A extends readonly [Arg<unknown>, Arg<unknown>, ...Arg<unknown>[]]>(
  ...args: A
): Expression<Maybe<A[number], Of<A[number]> & {}>> {
  return wrap(nodes.least(...args.map(node)))
}

/** CASE WHEN: without an else branch the result can be null. */
interface CaseState {
  readonly operand: ExpressionNode | undefined
  readonly whens: readonly { condition: ExpressionNode; result: ExpressionNode }[]
  readonly else_: ExpressionNode | undefined
}

const endCase = (state: CaseState) =>
  nodes.caseExpression(state.operand, [...state.whens], state.else_)

export class CaseBuilder<T, N extends null | never> {
  readonly #state: CaseState

  constructor(state: CaseState) {
    this.#state = state
  }

  when<R extends Arg<unknown>>(
    condition: ExpressionLike<boolean | null>,
    result: R,
  ): CaseBuilder<T | Of<R>, N> {
    const when = { condition: expressionNode(condition, ".when()"), result: node(result) }
    return new CaseBuilder({ ...this.#state, whens: [...this.#state.whens, when] })
  }

  else_<R extends Arg<unknown>>(result: R): CaseBuilder<T | Of<R>, never> {
    return new CaseBuilder({ ...this.#state, else_: node(result) })
  }

  end(): Expression<T | N> {
    return wrap(endCase(this.#state))
  }
}

/** CASE WHEN condition THEN result ... END */
export function case_(): CaseBuilder<never, null> {
  return new CaseBuilder({ operand: undefined, whens: [], else_: undefined })
}

export class CaseOnBuilder<V, T, N extends null | never> {
  readonly #state: CaseState

  constructor(state: CaseState) {
    this.#state = state
  }

  when<R extends Arg<unknown>>(value: Arg<V>, result: R): CaseOnBuilder<V, T | Of<R>, N> {
    const when = { condition: node(value), result: node(result) }
    return new CaseOnBuilder({ ...this.#state, whens: [...this.#state.whens, when] })
  }

  else_<R extends Arg<unknown>>(result: R): CaseOnBuilder<V, T | Of<R>, never> {
    return new CaseOnBuilder({ ...this.#state, else_: node(result) })
  }

  end(): Expression<T | N> {
    return wrap(endCase(this.#state))
  }
}

/** CASE operand WHEN value THEN result ... END */
export function caseOn<A extends Arg<unknown>>(operand: A): CaseOnBuilder<Of<A>, never, null> {
  return new CaseOnBuilder({ operand: node(operand), whens: [], else_: undefined })
}

// ── Aggregates ────────────────────────────────────────────────────────────

/** COUNT(*), or COUNT(x) which skips NULLs. Never null. */
export function count(): Expression<number>
export function count(x: Arg<unknown>, options?: { distinct?: boolean }): Expression<number>
export function count(x?: Arg<unknown>, options?: { distinct?: boolean }): Expression<number> {
  if (x === undefined) return wrap(nodes.count())
  return wrap(options?.distinct ? nodes.countDistinct(node(x)) : nodes.count(node(x)))
}

/** SUM over a group: null when the group has no non-null value. */
export function sum(x: Arg<Num>, options?: { distinct?: boolean }): Expression<number | null> {
  return wrap(options?.distinct ? nodes.sumDistinct(node(x)) : nodes.sum(node(x)))
}

export function avg(x: Arg<Num>, options?: { distinct?: boolean }): Expression<number | null> {
  return wrap(options?.distinct ? nodes.avgDistinct(node(x)) : nodes.avg(node(x)))
}

export function min<A extends Arg<unknown>>(x: A): Expression<Of<A> | null> {
  return wrap(nodes.min(node(x)))
}

export function max<A extends Arg<unknown>>(x: A): Expression<Of<A> | null> {
  return wrap(nodes.max(node(x)))
}

export function anyValue<A extends Arg<unknown>>(x: A): Expression<Of<A> | null> {
  return wrap(nodes.anyValue(node(x)))
}

/** Concatenates the group's strings. Order them with .orderBy(). */
export function stringAgg(x: Arg<Str>, delimiter: string): Expression<string | null> {
  return wrap(nodes.stringAgg(node(x), delimiter))
}

export function arrayAgg<A extends Arg<unknown>>(x: A): Expression<Of<A>[] | null> {
  return wrap(nodes.arrayAgg(node(x)))
}

export function jsonAgg<A extends Arg<unknown>>(x: A): Expression<Of<A>[] | null> {
  return wrap(nodes.jsonAgg(node(x)))
}

/** Pair with .withinGroup(). */
export function percentileCont(fraction: number): Expression<number | null> {
  return wrap(nodes.percentileCont(fraction))
}

export function percentileDisc(fraction: number): Expression<number | null> {
  return wrap(nodes.percentileDisc(fraction))
}

export function stddev(x: Arg<Num>): Expression<number | null> {
  return wrap(nodes.stddev(node(x)))
}

export function stddevSamp(x: Arg<Num>): Expression<number | null> {
  return wrap(nodes.stddevSamp(node(x)))
}

export function stddevPop(x: Arg<Num>): Expression<number | null> {
  return wrap(nodes.stddevPop(node(x)))
}

export function variance(x: Arg<Num>): Expression<number | null> {
  return wrap(nodes.variance(node(x)))
}

export function varianceSamp(x: Arg<Num>): Expression<number | null> {
  return wrap(nodes.varianceSamp(node(x)))
}

export function variancePop(x: Arg<Num>): Expression<number | null> {
  return wrap(nodes.variancePop(node(x)))
}

/** Bivariate aggregates take the dependent variable first, as the SQL standard does. */
export function corr(y: Arg<Num>, x: Arg<Num>): Expression<number | null> {
  return wrap(nodes.corr(node(y), node(x)))
}

export function covarPop(y: Arg<Num>, x: Arg<Num>): Expression<number | null> {
  return wrap(nodes.covarPop(node(y), node(x)))
}

export function covarSamp(y: Arg<Num>, x: Arg<Num>): Expression<number | null> {
  return wrap(nodes.covarSamp(node(y), node(x)))
}

export function regrSlope(y: Arg<Num>, x: Arg<Num>): Expression<number | null> {
  return wrap(nodes.regrSlope(node(y), node(x)))
}

export function regrIntercept(y: Arg<Num>, x: Arg<Num>): Expression<number | null> {
  return wrap(nodes.regrIntercept(node(y), node(x)))
}

export function regrR2(y: Arg<Num>, x: Arg<Num>): Expression<number | null> {
  return wrap(nodes.regrR2(node(y), node(x)))
}

export function bitAnd(x: Arg<Num>): Expression<number | null> {
  return wrap(nodes.bitAnd(node(x)))
}

export function bitOr(x: Arg<Num>): Expression<number | null> {
  return wrap(nodes.bitOr(node(x)))
}

export function bitXor(x: Arg<Num>): Expression<number | null> {
  return wrap(nodes.bitXor(node(x)))
}

export function boolAnd(x: Arg<boolean | null>): Expression<boolean | null> {
  return wrap(nodes.boolAnd(node(x)))
}

export function boolOr(x: Arg<boolean | null>): Expression<boolean | null> {
  return wrap(nodes.boolOr(node(x)))
}

// ── Window functions (finish with .over()) ────────────────────────────────

export function rowNumber(): Expression<number> {
  return wrap(nodes.rowNumber())
}

export function rank(): Expression<number> {
  return wrap(nodes.rank())
}

export function denseRank(): Expression<number> {
  return wrap(nodes.denseRank())
}

export function ntile(buckets: number): Expression<number> {
  return wrap(nodes.ntile(buckets))
}

/** The value offset rows back: null before the first row, unless a default is given. */
export function lag<A extends Arg<unknown>>(x: A, offset?: number): Expression<Of<A> | null>
export function lag<A extends Arg<unknown>, B extends Arg<unknown>>(
  x: A,
  offset: number,
  fallback: B,
): Expression<Of<A> | Of<B>>
export function lag(
  x: Arg<unknown>,
  offset?: number,
  fallback?: Arg<unknown>,
): Expression<unknown> {
  return wrap(nodes.lag(node(x), offset, fallback === undefined ? undefined : node(fallback)))
}

export function lead<A extends Arg<unknown>>(x: A, offset?: number): Expression<Of<A> | null>
export function lead<A extends Arg<unknown>, B extends Arg<unknown>>(
  x: A,
  offset: number,
  fallback: B,
): Expression<Of<A> | Of<B>>
export function lead(
  x: Arg<unknown>,
  offset?: number,
  fallback?: Arg<unknown>,
): Expression<unknown> {
  return wrap(nodes.lead(node(x), offset, fallback === undefined ? undefined : node(fallback)))
}

export function firstValue<A extends Arg<unknown>>(x: A): Expression<Of<A>> {
  return wrap(nodes.firstValue(node(x)))
}

export function lastValue<A extends Arg<unknown>>(x: A): Expression<Of<A>> {
  return wrap(nodes.lastValue(node(x)))
}

/** Null when the frame has fewer than n rows. */
export function nthValue<A extends Arg<unknown>>(x: A, n: number): Expression<Of<A> | null> {
  return wrap(nodes.nthValue(node(x), n))
}

// ── Strings ───────────────────────────────────────────────────────────────

export function upper<A extends Arg<Str>>(s: A): Expression<Maybe<A, string>> {
  return wrap(nodes.upper(node(s)))
}

export function lower<A extends Arg<Str>>(s: A): Expression<Maybe<A, string>> {
  return wrap(nodes.lower(node(s)))
}

/** Null when any argument can be null: MySQL returns NULL for one NULL argument. */
export function concat<const A extends readonly [Arg<Str>, ...Arg<Str>[]]>(
  ...args: A
): Expression<Maybe<A[number], string>> {
  return wrap(nodes.concat(...args.map(node)))
}

/** 1-based start, as in SQL. */
export function substring<A extends Arg<Str>>(
  s: A,
  start: number,
  length?: number,
): Expression<Maybe<A, string>> {
  return wrap(nodes.substring(node(s), start, length))
}

export function trim<A extends Arg<Str>>(s: A): Expression<Maybe<A, string>> {
  return wrap(nodes.trim(node(s)))
}

export function ltrim<A extends Arg<Str>>(s: A, chars?: Arg<string>): Expression<Maybe<A, string>> {
  return wrap(nodes.ltrim(node(s), chars === undefined ? undefined : node(chars)))
}

export function rtrim<A extends Arg<Str>>(s: A, chars?: Arg<string>): Expression<Maybe<A, string>> {
  return wrap(nodes.rtrim(node(s), chars === undefined ? undefined : node(chars)))
}

export function length<A extends Arg<Str>>(s: A): Expression<Maybe<A, number>> {
  return wrap(nodes.length(node(s)))
}

export function replace<A extends Arg<Str>>(
  s: A,
  needle: Arg<Str>,
  replacement: Arg<Str>,
): Expression<Maybe<A, string>> {
  return wrap(nodes.replace(node(s), node(needle), node(replacement)))
}

/** 1-based index of the first match, 0 when absent. */
export function position<A extends Arg<Str>, B extends Arg<Str>>(
  needle: A,
  haystack: B,
): Expression<Maybe<A | B, number>> {
  return wrap(nodes.position(node(needle), node(haystack)))
}

export function overlay<A extends Arg<Str>>(
  s: A,
  replacement: Arg<Str>,
  from: number,
  count?: number,
): Expression<Maybe<A, string>> {
  return wrap(nodes.overlay(node(s), node(replacement), from, count))
}

export function reverse<A extends Arg<Str>>(s: A): Expression<Maybe<A, string>> {
  return wrap(nodes.reverse(node(s)))
}

export function regexpReplace<A extends Arg<Str>>(
  s: A,
  pattern: string,
  replacement: string,
  flags?: string,
): Expression<Maybe<A, string>> {
  return wrap(nodes.regexpReplace(node(s), pattern, replacement, flags))
}

export function regexpLike<A extends Arg<Str>>(
  s: A,
  pattern: string,
  flags?: string,
): Expression<Maybe<A, boolean>> {
  return wrap(nodes.regexpLike(node(s), pattern, flags))
}

/** The captured groups of the first match: null when nothing matches. */
export function regexpMatches(
  s: Arg<Str>,
  pattern: string,
  flags?: string,
): Expression<string[] | null> {
  return wrap(nodes.regexpMatches(node(s), pattern, flags))
}

export function regexpSubstr(
  s: Arg<Str>,
  pattern: string,
  position?: number,
  occurrence?: number,
  flags?: string,
): Expression<string | null> {
  return wrap(nodes.regexpSubstr(node(s), pattern, position, occurrence, flags))
}

// ── Numbers ───────────────────────────────────────────────────────────────

export function abs<A extends Arg<Num>>(x: A): Expression<Maybe<A, number>> {
  return wrap(nodes.abs(node(x)))
}

export function round<A extends Arg<Num>>(x: A, precision?: number): Expression<Maybe<A, number>> {
  return wrap(nodes.round(node(x), precision))
}

export function ceil<A extends Arg<Num>>(x: A): Expression<Maybe<A, number>> {
  return wrap(nodes.ceil(node(x)))
}

export function floor<A extends Arg<Num>>(x: A): Expression<Maybe<A, number>> {
  return wrap(nodes.floor(node(x)))
}

export function power<A extends Arg<Num>, B extends Arg<Num>>(
  base: A,
  exponent: B,
): Expression<Maybe<A | B, number>> {
  return wrap(nodes.power(node(base), node(exponent)))
}

export function sqrt<A extends Arg<Num>>(x: A): Expression<Maybe<A, number>> {
  return wrap(nodes.sqrt(node(x)))
}

export function ln<A extends Arg<Num>>(x: A): Expression<Maybe<A, number>> {
  return wrap(nodes.ln(node(x)))
}

/** Base-10 logarithm on every dialect. */
export function log<A extends Arg<Num>>(x: A): Expression<Maybe<A, number>> {
  return wrap(nodes.log(node(x)))
}

export function exp<A extends Arg<Num>>(x: A): Expression<Maybe<A, number>> {
  return wrap(nodes.exp(node(x)))
}

export function sign<A extends Arg<Num>>(x: A): Expression<Maybe<A, number>> {
  return wrap(nodes.sign(node(x)))
}

export function pi(): Expression<number> {
  return wrap(nodes.pi())
}

export function degrees<A extends Arg<Num>>(x: A): Expression<Maybe<A, number>> {
  return wrap(nodes.degrees(node(x)))
}

export function radians<A extends Arg<Num>>(x: A): Expression<Maybe<A, number>> {
  return wrap(nodes.radians(node(x)))
}

export function sin<A extends Arg<Num>>(x: A): Expression<Maybe<A, number>> {
  return wrap(nodes.sin(node(x)))
}

export function cos<A extends Arg<Num>>(x: A): Expression<Maybe<A, number>> {
  return wrap(nodes.cos(node(x)))
}

export function tan<A extends Arg<Num>>(x: A): Expression<Maybe<A, number>> {
  return wrap(nodes.tan(node(x)))
}

// ── Dates ─────────────────────────────────────────────────────────────────

/** NOW(): PG and MySQL. currentTimestamp() is the portable keyword. */
export function now(): Expression<Date> {
  return wrap(nodes.now())
}

export function currentTimestamp(): Expression<Date> {
  return wrap(nodes.currentTimestamp())
}

export type ExtractField =
  | "year"
  | "month"
  | "day"
  | "hour"
  | "minute"
  | "second"
  | "dow"
  | "doy"
  | "week"
  | "quarter"
  | "epoch"
  | "isoyear"
  | "isodow"
  | "millisecond"
  | "milliseconds"
  | "microsecond"
  | "microseconds"
  | "century"
  | "decade"
  | "millennium"
  | "timezone"
  | "timezone_hour"
  | "timezone_minute"

export function extract<A extends Arg<Time>>(
  field: ExtractField | Uppercase<ExtractField>,
  x: A,
): Expression<Maybe<A, number>> {
  return wrap(nodes.extract(field, node(x)))
}

export function dateTrunc<A extends Arg<Time>>(unit: string, x: A): Expression<Maybe<A, Date>> {
  return wrap(nodes.dateTrunc(unit, node(x)))
}

/** The interval between two timestamps (the driver decides how it reads one). */
export function age(end: Arg<Time>, start?: Arg<Time>): Expression<unknown> {
  return wrap(nodes.age(node(end), start === undefined ? undefined : node(start)))
}

export function dateAdd<A extends Arg<Time>>(
  x: A,
  amount: number,
  unit: DateIntervalUnit,
): Expression<Maybe<A, Date>> {
  return wrap(nodes.dateAdd(node(x), amount, unit))
}

export function dateSub<A extends Arg<Time>>(
  x: A,
  amount: number,
  unit: DateIntervalUnit,
): Expression<Maybe<A, Date>> {
  return wrap(nodes.dateSub(node(x), amount, unit))
}

// ── Sequences ─────────────────────────────────────────────────────────────

export function nextval(sequence: string): Expression<number> {
  return wrap(nodes.nextval(sequence))
}

export function currval(sequence: string): Expression<number> {
  return wrap(nodes.currval(sequence))
}

export function setval(sequence: string, value: number, isCalled?: boolean): Expression<number> {
  return wrap(nodes.setval(sequence, value, isCalled))
}

// ── JSON ──────────────────────────────────────────────────────────────────

/** JSON_VALUE: the scalar at a path, null when the path is missing. */
export function jsonValue<T = unknown>(
  json: Arg<unknown>,
  path: string,
  options?: { returning?: string },
): Expression<T | null> {
  return wrap(nodes.jsonValue(node(json), path, options))
}

export function jsonQuery<T = unknown>(
  json: Arg<unknown>,
  path: string,
  options?: { returning?: string },
): Expression<T | null> {
  return wrap(nodes.jsonQuery(node(json), path, options))
}

export function jsonExists<A extends Arg<unknown>>(
  json: A,
  path: string,
): Expression<Maybe<A, boolean>> {
  return wrap(nodes.jsonExists(node(json), path))
}

export function toJson(x: Arg<unknown>): Expression<unknown> {
  return wrap(nodes.toJson(node(x)))
}

/** JSON_BUILD_OBJECT / JSON_OBJECT with the keys of the object. */
export function jsonBuildObject<R extends Readonly<Record<string, Arg<unknown>>>>(
  fields: R,
): Expression<{ [K in keyof R]: Of<R[K]> }> {
  return wrap(
    nodes.jsonBuildObject(
      ...Object.entries(fields).map(([k, v]): [string, ExpressionNode] => [k, node(v)]),
    ),
  )
}

// ── Arrays (PostgreSQL) ───────────────────────────────────────────────────

type ArrayArg = Arg<readonly unknown[] | null>

export function array<A extends Arg<unknown>>(elements: readonly A[]): Expression<Of<A>[]> {
  return wrap(nodes.arrayLiteral(elements.map(node)))
}

export function arrayContains(arr: ArrayArg, values: ArrayArg): Expression<boolean> {
  return wrap(nodes.arrayContains(node(arr), node(values)))
}

export function arrayContainedBy(arr: ArrayArg, values: ArrayArg): Expression<boolean> {
  return wrap(nodes.arrayContainedBy(node(arr), node(values)))
}

export function arrayOverlaps(arr: ArrayArg, values: ArrayArg): Expression<boolean> {
  return wrap(nodes.arrayOverlaps(node(arr), node(values)))
}

export function arrayAppend<A extends ArrayArg>(
  arr: A,
  element: Arg<Element<Of<A>>>,
): Expression<Maybe<A, Element<Of<A>>[]>> {
  return wrap(nodes.arrayAppend(node(arr), node(element)))
}

export function arrayPrepend<A extends ArrayArg>(
  element: Arg<Element<Of<A>>>,
  arr: A,
): Expression<Maybe<A, Element<Of<A>>[]>> {
  return wrap(nodes.arrayPrepend(node(element), node(arr)))
}

export function arrayCat<A extends ArrayArg>(
  a: A,
  b: ArrayArg,
): Expression<Maybe<A, Element<Of<A>>[]>> {
  return wrap(nodes.arrayCat(node(a), node(b)))
}

/** NULL for an empty array, as in PostgreSQL. */
export function arrayLength(arr: ArrayArg, dimension?: number): Expression<number | null> {
  return wrap(nodes.arrayLength(node(arr), dimension))
}

export function arrayPositions<A extends ArrayArg>(
  arr: A,
  element: Arg<Element<Of<A>>>,
): Expression<Maybe<A, number[]>> {
  return wrap(nodes.arrayPositions(node(arr), node(element)))
}

export function arrayPosition<A extends ArrayArg>(
  arr: A,
  element: Arg<Element<Of<A>>>,
): Expression<number | null> {
  return wrap(nodes.arrayPosition(node(arr), node(element)))
}

export function arrayRemove<A extends ArrayArg>(
  arr: A,
  element: Arg<Element<Of<A>>>,
): Expression<Maybe<A, Element<Of<A>>[]>> {
  return wrap(nodes.arrayRemove(node(arr), node(element)))
}

export function arrayReplace<A extends ArrayArg>(
  arr: A,
  find: Arg<Element<Of<A>>>,
  replacement: Arg<Element<Of<A>>>,
): Expression<Maybe<A, Element<Of<A>>[]>> {
  return wrap(nodes.arrayReplace(node(arr), node(find), node(replacement)))
}

export function arrayToString<A extends ArrayArg>(
  arr: A,
  separator: Arg<string>,
  nullString?: Arg<string>,
): Expression<Maybe<A, string>> {
  return wrap(
    nodes.arrayToString(
      node(arr),
      node(separator),
      nullString === undefined ? undefined : node(nullString),
    ),
  )
}

/** A set-returning function: use it in a select list or a lateral source. */
export function unnest<A extends ArrayArg>(arr: A): Expression<Element<Of<A>>> {
  return wrap(nodes.unnest(node(arr)))
}

/**
 * x = ANY(array): true when the comparison holds for at least one element. Takes an array value,
 * array(), or a one-column subquery; the printer refuses a bare column.
 */
export function anyOf<A extends ArrayArg>(arr: A): Expression<Element<Of<A>>>
export function anyOf<R>(query: RowSource<R>): Expression<SingleColumn<R>>
export function anyOf(operand: unknown): Expression<unknown> {
  return wrap(nodes.any(quantifiedOperand(operand)))
}

/** x = ALL(array). */
export function allOf<A extends ArrayArg>(arr: A): Expression<Element<Of<A>>>
export function allOf<R>(query: RowSource<R>): Expression<SingleColumn<R>>
export function allOf(operand: unknown): Expression<unknown> {
  return wrap(nodes.all(quantifiedOperand(operand)))
}

function quantifiedOperand(operand: unknown): ExpressionNode {
  if (isRowSource(operand)) return scalar(operand).node
  return node(operand)
}

function isRowSource(value: unknown): value is RowSource<unknown> {
  return typeof value === "object" && value !== null && "build" in value && !("node" in value)
}

// ── Grouping ──────────────────────────────────────────────────────────────

type GroupingItem = ExpressionLike<unknown>

export function groupingSets(
  sets: ReadonlyArray<ReadonlyArray<GroupingItem>>,
): Expression<unknown> {
  return wrap(
    nodes.groupingSets(sets.map((s) => s.map((e) => expressionNode(e, "groupingSets()")))),
  )
}

/** 1 on a subtotal row where the column was rolled up, 0 on a row that has its value. */
export function grouping(...columns: [GroupingItem, ...GroupingItem[]]): Expression<number> {
  return wrap(nodes.groupingOf(...columns.map((e) => expressionNode(e, "grouping()"))))
}

export function cube(...columns: GroupingItem[]): Expression<unknown> {
  return wrap(nodes.cube(...columns.map((e) => expressionNode(e, "cube()"))))
}

export function rollup(...columns: GroupingItem[]): Expression<unknown> {
  return wrap(nodes.rollup(...columns.map((e) => expressionNode(e, "rollup()"))))
}

// ── Other ─────────────────────────────────────────────────────────────────

/**
 * `(a, b, ...)`, to compare several values at once with `eq`, `neq`, `gt`, `gte`, `lt`, `lte` and
 * `in`. SQL Server has no row values: there the comparison is written out column by column, and a
 * tuple anywhere else, or against a query, throws.
 */
export function tuple<const A extends readonly Arg<unknown>[]>(
  ...items: A
): Expression<{ [I in keyof A]: Of<A[I]> }> {
  return wrap(nodes.tuple(...items.map(node)))
}

/** Full-text search over columns: the printer picks the dialect's syntax. */
export function textSearch(
  columns: readonly ExpressionLike<unknown>[],
  query: Arg<string>,
  options?: { mode?: FullTextSearchMode; language?: string },
): Expression<boolean> {
  return wrap(nodes.textSearch(columns.map(node), node(query), options))
}

/** A call to a named SQL function. The name must be a plain identifier. */
export function sqlFn<T = unknown>(name: string, ...args: Arg<unknown>[]): Expression<T> {
  return wrap(nodes.sqlFn(name, ...args.map(node)))
}

/** Like sqlFn, without checking the name: never pass user input. */
export function unsafeSqlFn<T = unknown>(name: string, ...args: Arg<unknown>[]): Expression<T> {
  return wrap(nodes.unsafeSqlFn(name, ...args.map(node)))
}

/** PostgreSQL merge_action(), for RETURNING on MERGE. */
export function mergeAction(): Expression<string> {
  return wrap(nodes.mergeAction())
}

/** SQL Server $action, for OUTPUT on MERGE. */
export function mergeActionMssql(): Expression<string> {
  return wrap(nodes.mergeActionMssql())
}
