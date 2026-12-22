import { lit as rawLit, param as rawParam } from "../ast/expression.ts"
import * as nodes from "../ast/function-nodes.ts"
import type { DateIntervalUnit } from "../ast/function-nodes.ts"
import type { ExpressionNode, FullTextSearchMode, FunctionHelper } from "../ast/nodes.ts"
import type { PlaceholderMarker } from "../builder/compiled.ts"
import { InvalidArgumentError } from "../errors.ts"
import { jsonCodec, vectorOperandCodec } from "../schema/codec.ts"
import type { Codec } from "../schema/codec.ts"
import { Bound } from "../utils/bind.ts"
import { nonNegativeInteger } from "../utils/integer.ts"
import { echo } from "../utils/quote.ts"
import { Expression, expressionNode, isExpressionValue, scalar } from "./expression.ts"
import type { ExpressionLike, RowSource, SingleColumn } from "./expression.ts"
import { UnnestExpression } from "./table-functions.ts"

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

type Summed = number | null | ExpressionLike<number | bigint | string | null>

/**
 * What `sum()` gives for a value of type T: a `bigint` for a `bigint()` column, a string for a
 * `numeric()` one, else a number.
 *
 * @example
 * ```ts
 * import type { SumOf } from "sumak/pg"
 *
 * const views: SumOf<bigint> = 9007199254740995n
 * const price: SumOf<string> = "31.00"
 * ```
 */
export type SumOf<T> = T extends bigint ? bigint : T extends string ? string : T & number

/**
 * What `avg()` gives for a value of type T: a string for a `numeric()` column, else a number.
 *
 * @example
 * ```ts
 * import type { AvgOf } from "sumak/pg"
 *
 * const views: AvgOf<bigint> = 1.5
 * const price: AvgOf<string> = "15.5000000000000000"
 * ```
 */
export type AvgOf<T> = T extends string ? string : T extends number | bigint ? number : never

/**
 * SUM over a group: null when the group has no non-null value. The sum of a `bigint()` column is a
 * `bigint` and the sum of a `numeric()` column a string, like the column; with `mode: "number"`,
 * and for every other argument, it is a number, and a sum beyond 2^53 throws `ResultDecodeError`.
 *
 * @example
 * ```ts
 * import { sum } from "sumak/pg"
 *
 * db.selectFrom("users").select(({ users }) => ({ total: sum(users.age) })).toSQL()
 * // SELECT SUM("age") AS "total" FROM "users"
 * ```
 */
export function sum<A extends Summed>(
  x: A,
  options?: { distinct?: boolean },
): Expression<SumOf<Of<A>> | null> {
  return wrap(options?.distinct ? nodes.sumDistinct(node(x)) : nodes.sum(node(x)))
}

/**
 * AVG over a group: null when the group has no non-null value. The average of a `numeric()` column
 * is a string with the digits the database gives; every other average is a number, rounded to what
 * a number holds, also that of a `bigint()` column.
 *
 * @example
 * ```ts
 * import { avg } from "sumak/pg"
 *
 * db.selectFrom("users").select(({ users }) => ({ mean: avg(users.age) })).toSQL()
 * // SELECT AVG("age") AS "mean" FROM "users"
 * ```
 */
export function avg<A extends Summed>(
  x: A,
  options?: { distinct?: boolean },
): Expression<AvgOf<Of<A>> | null> {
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

/**
 * Fills `s` on the left with `fill` up to `length` characters; a longer `s` is cut to `length`.
 * PostgreSQL and MySQL only: SQL Server and SQLite have no function for it. A plain `fill` cannot
 * be empty, because the databases disagree on what that means.
 *
 * @example
 * ```ts
 * import { lpad } from "sumak/pg"
 *
 * db.selectFrom("users").select(({ users }) => ({ ref: lpad(users.name, 8, "0") })).toSQL()
 * // SELECT lpad("name", 8, $1) AS "ref" FROM "users"
 * ```
 */
export function lpad<A extends Arg<Str>>(
  s: A,
  length: number,
  fill: Arg<string>,
): Expression<Maybe<A, string>> {
  return padded("lpad", s, length, fill)
}

/**
 * Fills `s` on the right with `fill` up to `length` characters; the rules are those of `lpad`.
 *
 * @example
 * ```ts
 * import { rpad } from "sumak/mysql"
 *
 * mysqlDb.selectFrom("users").select(({ users }) => ({ ref: rpad(users.name, 8, ".") })).toSQL()
 * // SELECT RPAD(`name`, 8, ?) AS `ref` FROM `users`
 * ```
 */
export function rpad<A extends Arg<Str>>(
  s: A,
  length: number,
  fill: Arg<string>,
): Expression<Maybe<A, string>> {
  return padded("rpad", s, length, fill)
}

function padded<R>(
  name: "lpad" | "rpad",
  s: unknown,
  length: number,
  fill: unknown,
): Expression<R> {
  if (fill === "")
    throw new InvalidArgumentError(`${name}() needs a fill of at least one character`)
  return wrap(
    nodes.helperCall(name, name, [node(s), whole(length, `${name}() length`), node(fill)]),
  )
}

/** A length, a count or a number of digits, printed as a number. */
function whole(value: number, method: string): ExpressionNode {
  return Object.freeze(rawLit(nonNegativeInteger(value, method)))
}

/**
 * The first `length` characters.
 *
 * @example
 * ```ts
 * import { left } from "sumak/pg"
 *
 * db.selectFrom("users").select(({ users }) => ({ initial: left(users.name, 1) })).toSQL()
 * // SELECT left("name", 1) AS "initial" FROM "users"
 * ```
 */
export function left<A extends Arg<Str>>(s: A, length: number): Expression<Maybe<A, string>> {
  return wrap(nodes.helperCall("left", "left", [node(s), whole(length, "left() length")]))
}

/**
 * The last `length` characters.
 *
 * @example
 * ```ts
 * import { right } from "sumak/sqlite"
 *
 * sqliteDb.selectFrom("users").select(({ users }) => ({ end: right(users.name, 2) })).toSQL()
 * // SELECT substr("name", -2, 2) AS "end" FROM "users"
 * ```
 */
export function right<A extends Arg<Str>>(s: A, length: number): Expression<Maybe<A, string>> {
  return wrap(nodes.helperCall("right", "right", [node(s), whole(length, "right() length")]))
}

/**
 * `s` repeated `times` times. SQLite has no function for it.
 *
 * @example
 * ```ts
 * import { repeat } from "sumak/mssql"
 *
 * mssqlDb.selectFrom("users").select({ line: repeat("-", 20) }).toSQL()
 * // SELECT REPLICATE(@p0, 20) AS [line] FROM [users]
 * ```
 */
export function repeat<A extends Arg<Str>>(s: A, times: number): Expression<Maybe<A, string>> {
  return wrap(nodes.helperCall("repeat", "repeat", [node(s), whole(times, "repeat() times")]))
}

/**
 * The values joined by `separator`. A NULL value is skipped, not printed as an empty string.
 *
 * @example
 * ```ts
 * import { concatWs } from "sumak/pg"
 *
 * db.selectFrom("users").select(({ users }) => ({ line: concatWs(", ", users.name, users.bio) })).toSQL()
 * // SELECT concat_ws($1::text, "name", "bio") AS "line" FROM "users"
 * ```
 */
export function concatWs(
  separator: Arg<string>,
  first: Arg<Str>,
  second: Arg<Str>,
  ...rest: Arg<Str>[]
): Expression<string> {
  const values = [first, second, ...rest]
  if (values.some((value) => value === undefined)) {
    throw new InvalidArgumentError("concatWs() takes a separator and two values or more")
  }
  return wrap(nodes.helperCall("concatWs", "concat_ws", [separator, ...values].map(node)))
}

// ── Numbers ───────────────────────────────────────────────────────────────

export function abs<A extends Arg<Num>>(x: A): Expression<Maybe<A, number>> {
  return wrap(nodes.abs(node(x)))
}

export function round<A extends Arg<Num>>(x: A, precision?: number): Expression<Maybe<A, number>> {
  return wrap(nodes.round(node(x), precision))
}

/**
 * Cuts `x` to `digits` decimal digits, toward zero. SQLite cuts to a whole number only: `digits`
 * other than 0 throws there.
 *
 * @example
 * ```ts
 * import { trunc } from "sumak/pg"
 *
 * db.selectFrom("users").select(({ users }) => ({ decade: trunc(users.age, 1) })).toSQL()
 * // SELECT trunc("age"::numeric, 1)::float8 AS "decade" FROM "users"
 * ```
 */
export function trunc<A extends Arg<Num>>(x: A, digits = 0): Expression<Maybe<A, number>> {
  return wrap(nodes.helperCall("trunc", "trunc", [node(x), whole(digits, "trunc() digits")]))
}

/**
 * The angle of the point (x, y) in radians, from -pi to pi. The first argument is y.
 *
 * @example
 * ```ts
 * import { atan2 } from "sumak/mssql"
 *
 * mssqlDb.selectFrom("users").select(({ users }) => ({ angle: atan2(users.age, 10) })).toSQL()
 * // SELECT ATN2([age], @p0) AS [angle] FROM [users]
 * ```
 */
export function atan2<A extends Arg<Num>, B extends Arg<Num>>(
  y: A,
  x: B,
): Expression<Maybe<A | B, number>> {
  return wrap(nodes.helperCall("atan2", "atan2", [node(y), node(x)]))
}

/**
 * A random number from 0 up to, not including, 1: a new one for every row. SQL Server has none,
 * its `RAND()` is one value for the whole statement.
 *
 * @example
 * ```ts
 * import { random } from "sumak/pg"
 *
 * db.selectFrom("users").select("id").orderBy(() => random()).limit(10).toSQL()
 * // SELECT "id" FROM "users" ORDER BY random() ASC LIMIT $1
 * ```
 */
export function random(): Expression<number> {
  return wrap(nodes.helperCall("random", "random", []))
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

/**
 * How many calendar boundaries lie between `start` and `end`, as SQL Server counts them: from
 * 31 December to 1 January is 1 day, 1 month and 1 year. It is negative when `end` is earlier.
 * These are not completed units: MySQL's `TIMESTAMPDIFF` counts those.
 *
 * On PostgreSQL a `timestamptz` is read in the time zone of the session, and a plain `Date` in UTC.
 *
 * @example
 * ```ts
 * import { dateDiff, now } from "sumak/pg"
 *
 * db.selectFrom("users").select(({ users }) => ({ days: dateDiff("day", users.deletedAt, now()) })).toSQL()
 * // SELECT (NOW()::date - "deletedAt"::date) AS "days" FROM "users"
 * ```
 */
export function dateDiff<A extends Arg<Time>, B extends Arg<Time>>(
  unit: "day" | "month" | "year",
  start: A,
  end: B,
): Expression<Maybe<A | B, number>> {
  const helper = DATE_DIFF.get(unit)
  if (helper === undefined) {
    throw new InvalidArgumentError(`dateDiff() counts "day", "month" or "year", got ${echo(unit)}`)
  }
  return wrap(nodes.helperCall(helper, "date_diff", [node(start), node(end)]))
}

const DATE_DIFF: ReadonlyMap<string, FunctionHelper> = new Map([
  ["day", "dateDiffDay"],
  ["month", "dateDiffMonth"],
  ["year", "dateDiffYear"],
])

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

function operand(value: unknown, codec: Codec<any>): ExpressionNode {
  return isExpressionValue(value) ? value.node : Object.freeze(rawParam(0, value, codec))
}

/** A value bound as JSON text; null is the JSON null, not SQL NULL. */
function jsonOperand(value: unknown): ExpressionNode {
  return value === null ? node(new Bound("json", null)) : operand(value, jsonCodec)
}

function pathOperand(segments: readonly (string | number)[], method: string): ExpressionNode {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new InvalidArgumentError(`${method} needs a path of at least one key or index`)
  }
  return node(segments.map(String))
}

/**
 * True when the JSON `a` contains the JSON `b`: a plain value, which is bound as JSON, or an
 * expression. On PostgreSQL `a` is a `jsonb` expression, and a GIN index on it serves the call.
 *
 * Each database has its own containment. On MySQL and MariaDB an array contains what one of its
 * elements contains: `[[1, 2]]` contains `[1]`, `[{ "a": 1, "b": 2 }]` contains `{ "a": 1 }` and
 * `{ "a": [1, 2] }` contains `{ "a": 1 }`. None of the three is true on PostgreSQL.
 *
 * @example
 * ```ts
 * import { jsonContains } from "sumak/pg"
 *
 * db.selectFrom("articles").select("id").where(({ articles }) => jsonContains(articles.meta, { status: "live" })).toSQL()
 * // SELECT "id" FROM "articles" WHERE ("meta" @> $1::jsonb)
 * ```
 */
export function jsonContains<A extends ExpressionLike<unknown>>(
  a: A,
  b: unknown,
): Expression<Maybe<A, boolean>> {
  return wrap(nodes.helperCall("jsonContains", "json_contains", [node(a), jsonOperand(b)]))
}

/**
 * True when the jsonb `b` contains the jsonb `a`: `jsonContains` the other way round, with
 * PostgreSQL's containment.
 *
 * @example
 * ```ts
 * import { jsonContainedBy } from "sumak/pg"
 *
 * db.selectFrom("articles").select("id").where(({ articles }) => jsonContainedBy(articles.meta, { status: "live", lang: "en" })).toSQL()
 * // SELECT "id" FROM "articles" WHERE ("meta" <@ $1::jsonb)
 * ```
 */
export function jsonContainedBy<A extends ExpressionLike<unknown>>(
  a: A,
  b: unknown,
): Expression<Maybe<A, boolean>> {
  return wrap(nodes.helperCall("jsonContainedBy", "json_contained_by", [node(a), jsonOperand(b)]))
}

/**
 * True when the jsonb object has the key, or the jsonb array has the string, at its top level.
 *
 * @example
 * ```ts
 * import { jsonHasKey } from "sumak/pg"
 *
 * db.selectFrom("articles").select("id").where(({ articles }) => jsonHasKey(articles.meta, "draft")).toSQL()
 * // SELECT "id" FROM "articles" WHERE ("meta" ? $1)
 * ```
 */
export function jsonHasKey<A extends ExpressionLike<unknown>>(
  a: A,
  key: Arg<string>,
): Expression<Maybe<A, boolean>> {
  return wrap(nodes.helperCall("jsonHasKey", "json_has_key", [node(a), node(key)]))
}

/**
 * True when the jsonb value has at least one of the keys at its top level.
 *
 * @example
 * ```ts
 * import { jsonHasAnyKey } from "sumak/pg"
 *
 * db.selectFrom("articles").select("id").where(({ articles }) => jsonHasAnyKey(articles.meta, ["draft", "hidden"])).toSQL()
 * // SELECT "id" FROM "articles" WHERE ("meta" ?| $1::text[])
 * ```
 */
export function jsonHasAnyKey<A extends ExpressionLike<unknown>>(
  a: A,
  keys: Arg<readonly string[]>,
): Expression<Maybe<A, boolean>> {
  return wrap(nodes.helperCall("jsonHasAnyKey", "json_has_any_key", [node(a), node(keys)]))
}

/**
 * True when the jsonb value has every one of the keys at its top level.
 *
 * @example
 * ```ts
 * import { jsonHasAllKeys } from "sumak/pg"
 *
 * db.selectFrom("articles").select("id").where(({ articles }) => jsonHasAllKeys(articles.meta, ["title", "lang"])).toSQL()
 * // SELECT "id" FROM "articles" WHERE ("meta" ?& $1::text[])
 * ```
 */
export function jsonHasAllKeys<A extends ExpressionLike<unknown>>(
  a: A,
  keys: Arg<readonly string[]>,
): Expression<Maybe<A, boolean>> {
  return wrap(nodes.helperCall("jsonHasAllKeys", "json_has_all_keys", [node(a), node(keys)]))
}

/**
 * Two jsonb values joined: the keys of `b` replace those of `a` at the top level, and arrays are
 * appended. A plain value is bound as JSON. The result keeps the type of `a`.
 *
 * @example
 * ```ts
 * import { jsonConcat } from "sumak/pg"
 *
 * db.update("articles").set(({ articles }) => ({ meta: jsonConcat(articles.meta, { status: "live" }) })).where(({ articles }) => articles.id.eq(1)).toSQL()
 * // UPDATE "articles" SET "meta" = ("meta" || $1::jsonb) WHERE ("id" = $2)
 * ```
 */
export function jsonConcat<A extends ExpressionLike<unknown>>(a: A, b: unknown): Expression<Of<A>> {
  return wrap(nodes.helperCall("jsonConcat", "json_concat", [node(a), jsonOperand(b)]))
}

/**
 * The jsonb value without what is at `path`: keys, and indexes into arrays.
 *
 * @example
 * ```ts
 * import { jsonDeletePath } from "sumak/pg"
 *
 * db.update("articles").set(({ articles }) => ({ meta: jsonDeletePath(articles.meta, ["tags", 0]) })).where(({ articles }) => articles.id.eq(1)).toSQL()
 * // UPDATE "articles" SET "meta" = ("meta" #- $1::text[]) WHERE ("id" = $2)
 * ```
 */
export function jsonDeletePath<A extends ExpressionLike<unknown>>(
  a: A,
  path: readonly (string | number)[],
): Expression<Of<A>> {
  return wrap(
    nodes.helperCall("jsonDeletePath", "json_delete_path", [
      node(a),
      pathOperand(path, "jsonDeletePath()"),
    ]),
  )
}

/**
 * The jsonb value with `value` at `path`: keys, and indexes into arrays. With `create: false` a
 * path that is missing leaves the value as it was. A plain `value` is bound as JSON.
 *
 * @example
 * ```ts
 * import { jsonSet } from "sumak/pg"
 *
 * db.update("articles").set(({ articles }) => ({ meta: jsonSet(articles.meta, ["status"], "live") })).where(({ articles }) => articles.id.eq(1)).toSQL()
 * // UPDATE "articles" SET "meta" = jsonb_set("meta", $1::text[], $2::jsonb, true) WHERE ("id" = $3)
 * ```
 */
export function jsonSet<A extends ExpressionLike<unknown>>(
  a: A,
  path: readonly (string | number)[],
  value: unknown,
  options?: { create?: boolean },
): Expression<Of<A>> {
  return wrap(
    nodes.helperCall("jsonSet", "jsonb_set", [
      node(a),
      pathOperand(path, "jsonSet()"),
      jsonOperand(value),
      Object.freeze(rawLit(options?.create !== false)),
    ]),
  )
}

// ── Vectors (pgvector) ────────────────────────────────────────────────────

type VectorArg = readonly number[] | ExpressionLike<readonly number[] | null> | PlaceholderMarker

function distance<A extends ExpressionLike<unknown>>(
  helper: FunctionHelper,
  name: string,
  column: A,
  value: VectorArg,
): Expression<Maybe<A, number>> {
  return wrap(nodes.helperCall(helper, name, [node(column), operand(value, vectorOperandCodec)]))
}

/**
 * The Euclidean distance of two pgvector values (`<->`): `value` is an array of numbers or another
 * vector column. An index with `vector_l2_ops` serves an ascending order by it.
 *
 * @example
 * ```ts
 * import { l2Distance } from "sumak/pg"
 *
 * db.selectFrom("articles").select("id").orderBy(({ articles }) => l2Distance(articles.embedding, [1, 2, 3])).limit(5).toSQL()
 * // SELECT "id" FROM "articles" ORDER BY ("embedding" <-> $1::vector) ASC LIMIT $2
 * ```
 */
export function l2Distance<A extends ExpressionLike<readonly number[] | null>>(
  column: A,
  value: VectorArg,
): Expression<Maybe<A, number>> {
  return distance("l2Distance", "l2_distance", column, value)
}

/**
 * The cosine distance of two pgvector values (`<=>`), from 0 to 2: 1 minus the cosine similarity.
 * An index with `vector_cosine_ops` serves an ascending order by it.
 *
 * @example
 * ```ts
 * import { cosineDistance } from "sumak/pg"
 *
 * db.selectFrom("articles").select(({ articles }) => ({ distance: cosineDistance(articles.embedding, [1, 2, 3]) })).toSQL()
 * // SELECT ("embedding" <=> $1::vector) AS "distance" FROM "articles"
 * ```
 */
export function cosineDistance<A extends ExpressionLike<readonly number[] | null>>(
  column: A,
  value: VectorArg,
): Expression<Maybe<A, number>> {
  return distance("cosineDistance", "cosine_distance", column, value)
}

/**
 * The inner product of two pgvector values times -1 (`<#>`), so an ascending order, which an index
 * with `vector_ip_ops` serves, finds the largest inner product first.
 *
 * @example
 * ```ts
 * import { negativeInnerProduct } from "sumak/pg"
 *
 * db.selectFrom("articles").select("id").orderBy(({ articles }) => negativeInnerProduct(articles.embedding, [1, 2, 3])).toSQL()
 * // SELECT "id" FROM "articles" ORDER BY ("embedding" <#> $1::vector) ASC
 * ```
 */
export function negativeInnerProduct<A extends ExpressionLike<readonly number[] | null>>(
  column: A,
  value: VectorArg,
): Expression<Maybe<A, number>> {
  return distance("negativeInnerProduct", "vector_negative_inner_product", column, value)
}

/**
 * The taxicab distance of two pgvector values (`<+>`), from pgvector 0.7.0. An index with
 * `vector_l1_ops` serves an ascending order by it.
 *
 * @example
 * ```ts
 * import { l1Distance } from "sumak/pg"
 *
 * db.selectFrom("articles").select(({ articles }) => ({ distance: l1Distance(articles.embedding, [1, 2, 3]) })).toSQL()
 * // SELECT ("embedding" <+> $1::vector) AS "distance" FROM "articles"
 * ```
 */
export function l1Distance<A extends ExpressionLike<readonly number[] | null>>(
  column: A,
  value: VectorArg,
): Expression<Maybe<A, number>> {
  return distance("l1Distance", "l1_distance", column, value)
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

/**
 * The elements of an array, one per row: a value in a select list, or with `.as(alias, [column])` a
 * table for FROM and the joins.
 *
 * @example
 * ```ts
 * import { unnest } from "sumak/pg"
 *
 * db.selectFrom(unnest([1, 2]).as("t", ["v"])).select("v").toSQL()
 * // SELECT "v" FROM unnest(CAST($1 AS int4[])) AS "t"("v")
 * // params: [[1, 2]]
 * ```
 */
export function unnest<A extends ArrayArg>(arr: A): UnnestExpression<Element<Of<A>>> {
  return new UnnestExpression(node(arr))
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

/**
 * Full-text search over columns: the printer picks the dialect's syntax. The mode `"web"` reads the
 * query as a search box does (words, `"a phrase"`, `or`, `-not`) and never fails on it; it is
 * PostgreSQL only.
 *
 * On SQLite the columns are those of one FTS5 table, and a row matches when it has every word of the
 * query in them. The words are quoted, so nothing in the query is an operator of FTS5; the mode
 * `"boolean"` hands it over as FTS5 syntax (`sql*`, `a OR b`, `"a phrase"`), which a user must not
 * write: what FTS5 cannot read is an error, and it can name other columns.
 *
 * @example
 * ```ts
 * import { textSearch } from "sumak/pg"
 *
 * db.selectFrom("articles").select("id").where(({ articles }) => textSearch([articles.body], 'fast "type safe" -slow', { mode: "web", language: "english" })).toSQL()
 * // SELECT "id" FROM "articles"
 * //   WHERE (to_tsvector('english', "body") @@ websearch_to_tsquery('english', $1))
 * ```
 */
export function textSearch(
  columns: readonly ExpressionLike<unknown>[],
  query: Arg<string>,
  options?: { mode?: FullTextSearchMode; language?: string },
): Expression<boolean> {
  return wrap(nodes.textSearch(columns.map(node), node(query), options))
}

/**
 * How well a row matches a `textSearch()`; a larger number is a better match on both databases.
 * PostgreSQL prints `ts_rank`. SQLite prints `-bm25("table")`: the searched column belongs to an
 * FTS5 table that is in FROM without an alias, and the same search is in WHERE.
 *
 * @example
 * ```ts
 * import { textRank, textSearch } from "sumak/pg"
 *
 * db.selectFrom("articles")
 *   .select(({ articles }) => ({ id: articles.id, rank: textRank(textSearch([articles.body], "sumak")) }))
 *   .where(({ articles }) => textSearch([articles.body], "sumak"))
 *   .orderBy("rank", "DESC")
 *   .toSQL()
 * // SELECT "id", ts_rank(to_tsvector("body"), to_tsquery($1)) AS "rank" FROM "articles"
 * //   WHERE (to_tsvector("body") @@ to_tsquery($2)) ORDER BY "rank" DESC
 * ```
 */
export function textRank(search: ExpressionLike<boolean>): Expression<number> {
  return wrap(nodes.helperCall("textRank", "text_rank", [searchNode(search, "textRank()")]))
}

/**
 * The text of a column with the matches of a `textSearch()` between `start` and `stop`.
 *
 * PostgreSQL takes the column first and prints `ts_headline`; the markers may not hold a comma, a
 * quote or a backslash. SQLite takes the search first and `column`, the position of the column in
 * the FTS5 table from 0; the table is in FROM without an alias. The text itself is not escaped:
 * escape it before you put it in HTML.
 *
 * @example
 * ```ts
 * import { highlight, textSearch } from "sumak/pg"
 *
 * db.selectFrom("articles")
 *   .select(({ articles }) => ({
 *     text: highlight(articles.body, textSearch([articles.body], "sumak"), { start: "<b>", stop: "</b>" }),
 *   }))
 *   .toSQL()
 * // SELECT ts_headline("body", to_tsquery($1), $2) AS "text" FROM "articles"
 * ```
 */
export function highlight<A extends ExpressionLike<Str>>(
  column: A,
  search: ExpressionLike<boolean>,
  markers: { start: string; stop: string },
): Expression<Maybe<A, string>>
export function highlight(
  search: ExpressionLike<boolean>,
  options: { column: number; start: string; stop: string },
): Expression<string | null>
export function highlight(
  first: ExpressionLike<unknown>,
  second: unknown,
  third?: { start: string; stop: string },
): Expression<any> {
  if (third !== undefined) {
    const options = `StartSel="${marker(third.start)}", StopSel="${marker(third.stop)}"`
    return wrap(
      nodes.helperCall("tsHeadline", "ts_headline", [
        node(first),
        searchNode(second, "highlight()"),
        node(options),
      ]),
    )
  }
  const { column, start, stop } = second as { column: number; start: string; stop: string }
  return wrap(
    nodes.helperCall("ftsHighlight", "highlight", [
      searchNode(first, "highlight()"),
      whole(column, "highlight() column"),
      node(start),
      node(stop),
    ]),
  )
}

function searchNode(value: unknown, method: string): ExpressionNode {
  const search = expressionNode(value, method)
  if (search.type === "full_text_search") return search
  throw new InvalidArgumentError(`${method} takes the result of textSearch()`)
}

function marker(value: string): string {
  if (typeof value === "string" && !/[,'"\\]/.test(value)) return value
  throw new InvalidArgumentError(
    "highlight() on PostgreSQL takes markers without a comma, a quote or a backslash",
  )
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
