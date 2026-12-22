import type { KnownArgument, ParamNode } from "../ast/nodes.ts"
import { isPlaceholder } from "../builder/compiled.ts"
import type { PlaceholderMarker } from "../builder/compiled.ts"
import { InvalidExpressionError } from "../errors.ts"
import { booleanResultCodec } from "../schema/codec.ts"
import {
  elementOf,
  multirangeCodec,
  rangeCodec,
  rangeElementCodec,
  rangeTypeOf,
} from "../schema/range.ts"
import type { BoundedRange, MultirangeInput, Range, RangeInput } from "../schema/range.ts"
import type { Expression, ExpressionLike } from "./expression.ts"
import type { Maybe, Of } from "./functions.ts"
import { openOperand, ruleCall } from "./rule-call.ts"

/**
 * A range or multirange column, or an expression made from one.
 *
 * @example
 * ```ts
 * import type { RangeExpression } from "sumak/pg"
 *
 * const isRange = (value: RangeExpression) => value.node
 * ```
 */
export type RangeExpression =
  | ExpressionLike<string | null>
  | ExpressionLike<Range<any> | readonly BoundedRange<any>[] | null>

/**
 * The type of the ends of a range or multirange value.
 *
 * @example
 * ```ts
 * import type { Range, RangeEnd } from "sumak/pg"
 *
 * type Instant = RangeEnd<Range<Date>> // Date
 * ```
 */
export type RangeEnd<V> = V extends readonly (infer R)[]
  ? RangeEnd<R>
  : V extends { readonly from: infer F }
    ? NonNullable<F>
    : never

/**
 * An end as it is written: what the plain column of that type takes.
 *
 * @example
 * ```ts
 * import type { RangeEndInput } from "sumak/pg"
 *
 * const start: RangeEndInput<Date> = "2024-01-01T00:00:00Z"
 * ```
 */
export type RangeEndInput<T> = T extends bigint
  ? bigint | number
  : T extends Date
    ? Date | string
    : T

/**
 * A range next to a range column with ends of type `T`: a value, a column or an expression.
 *
 * @example
 * ```ts
 * import type { RangeValue } from "sumak/pg"
 *
 * const firstFour: RangeValue<number> = { from: 1, to: 5 }
 * ```
 */
export type RangeValue<T> = RangeInput<RangeEndInput<T>> | ExpressionLike<Range<T> | null>

/**
 * A multirange next to a range column with ends of type `T`: a value, a column or an expression.
 *
 * @example
 * ```ts
 * import type { MultirangeValue } from "sumak/pg"
 *
 * const rows: MultirangeValue<number> = [{ from: 1, to: 5 }, { from: 9, to: null }]
 * ```
 */
export type MultirangeValue<T> =
  | MultirangeInput<RangeEndInput<T>>
  | ExpressionLike<readonly BoundedRange<T>[] | null>

/**
 * What goes next to the range `A`: a range or multirange with ends of the same type.
 *
 * @example
 * ```ts
 * import type { Range, RangeLike } from "sumak/pg"
 *
 * const during: RangeLike<Range<Date>> = { from: new Date(), to: null }
 * ```
 */
export type RangeLike<A> =
  | PlaceholderMarker
  | (NonNullable<Of<A>> extends string
      ? string | ExpressionLike<string | null>
      : RangeValue<RangeEnd<NonNullable<Of<A>>>> | MultirangeValue<RangeEnd<NonNullable<Of<A>>>>)

/**
 * As `RangeLike`, but a range next to a range and a multirange next to a multirange.
 *
 * @example
 * ```ts
 * import type { Range, SameRangeKind } from "sumak/pg"
 *
 * const during: SameRangeKind<Range<Date>> = { from: new Date(), to: null }
 * ```
 */
export type SameRangeKind<A> =
  | PlaceholderMarker
  | (NonNullable<Of<A>> extends string
      ? string | ExpressionLike<string | null>
      : NonNullable<Of<A>> extends readonly unknown[]
        ? MultirangeValue<RangeEnd<NonNullable<Of<A>>>>
        : RangeValue<RangeEnd<NonNullable<Of<A>>>>)

/**
 * One value of the type the range `A` is made of.
 *
 * @example
 * ```ts
 * import type { Range, RangeElement } from "sumak/pg"
 *
 * const at: RangeElement<Range<Date>> = new Date()
 * ```
 */
export type RangeElement<A> =
  | PlaceholderMarker
  | (NonNullable<Of<A>> extends string
      ? string | number | bigint | Date | ExpressionLike<string | number | bigint | Date | null>
      : | RangeEndInput<RangeEnd<NonNullable<Of<A>>>>
        | ExpressionLike<RangeEnd<NonNullable<Of<A>>> | null>)

function typeOf(like: KnownArgument | undefined) {
  const type = rangeTypeOf(like?.dataType)
  if (type === undefined) {
    throw new InvalidExpressionError(
      "A range value takes its type from the range column it is compared with, and no argument of " +
        "this function is one. Declare the column with tstzrange() or another range type of sumak/pg.",
    )
  }
  return type
}

function bindRange(param: ParamNode, like: KnownArgument | undefined): ParamNode {
  const { subtype, multi } = typeOf(like)
  const { value } = param
  const text = typeof value === "string"
  const list = text
    ? value.trimStart().startsWith("{")
    : isPlaceholder(value)
      ? multi
      : Array.isArray(value)
  const codecOf = list ? multirangeCodec : rangeCodec
  return Object.freeze({
    ...param,
    castType: `${subtype}${list ? "multirange" : "range"}`,
    ...(like?.codec === undefined ? {} : { codec: list === multi ? like.codec : codecOf(subtype) }),
  })
}

function bindElement(param: ParamNode, like: KnownArgument | undefined): ParamNode {
  const { codec, type } = elementOf(typeOf(like).subtype)
  const text = like?.codec === undefined && typeof param.value === "string"
  return Object.freeze({ ...param, castType: type, ...(text ? {} : { codec }) })
}

function compared<R>(name: string, operator: string, a: unknown, b: unknown): Expression<R> {
  return ruleCall(name, [openOperand(a), openOperand(b)], {
    feature: "RANGE_OPERATORS",
    operator,
    result: booleanResultCodec,
    bind: bindRange,
  })
}

/**
 * True when the two ranges have a value in common (`&&`). The value takes the type of the column;
 * on a multirange column it can be a range too, and the other way round. A GiST index serves it.
 *
 * @example
 * ```ts
 * import { rangeOverlaps } from "sumak/pg"
 *
 * const from = new Date()
 * db.selectFrom("bookings").select("id").where(({ bookings }) => rangeOverlaps(bookings.during, { from, to: null })).toSQL()
 * // SELECT "id" FROM "bookings" WHERE ("during" && $1::tstzrange)
 * ```
 */
export function rangeOverlaps<A extends RangeExpression, B extends RangeLike<A>>(
  range: A,
  other: B,
): Expression<Maybe<A | B, boolean>> {
  return compared("range_overlaps", "&&", range, other)
}

/**
 * True when `range` contains every value of `other` (`@>`). Every range contains the empty one. For
 * one value use `rangeContainsElement`.
 *
 * @example
 * ```ts
 * import { rangeContains } from "sumak/pg"
 *
 * const from = new Date()
 * db.selectFrom("bookings").select("id").where(({ bookings }) => rangeContains(bookings.during, { from, to: null })).toSQL()
 * // SELECT "id" FROM "bookings" WHERE ("during" @> $1::tstzrange)
 * ```
 */
export function rangeContains<A extends RangeExpression, B extends RangeLike<A>>(
  range: A,
  other: B,
): Expression<Maybe<A | B, boolean>> {
  return compared("range_contains", "@>", range, other)
}

/**
 * True when `other` contains every value of `range` (`<@`).
 *
 * @example
 * ```ts
 * import { rangeContainedBy } from "sumak/pg"
 *
 * const from = new Date()
 * db.selectFrom("bookings").select("id").where(({ bookings }) => rangeContainedBy(bookings.during, { from, to: null })).toSQL()
 * // SELECT "id" FROM "bookings" WHERE ("during" <@ $1::tstzrange)
 * ```
 */
export function rangeContainedBy<A extends RangeExpression, B extends RangeLike<A>>(
  range: A,
  other: B,
): Expression<Maybe<A | B, boolean>> {
  return compared("range_contained_by", "<@", range, other)
}

/**
 * True when a range or multirange contains one value (`@>`): a value of the type of its ends, or a
 * column of that type.
 *
 * @example
 * ```ts
 * import { rangeContainsElement } from "sumak/pg"
 *
 * db.selectFrom("bookings").select("id").where(({ bookings }) => rangeContainsElement(bookings.during, new Date())).toSQL()
 * // SELECT "id" FROM "bookings" WHERE ("during" @> $1::timestamptz)
 * ```
 */
export function rangeContainsElement<A extends RangeExpression, B extends RangeElement<A>>(
  range: A,
  element: B,
): Expression<Maybe<A | B, boolean>> {
  return ruleCall("range_contains_elem", [openOperand(range), openOperand(element)], {
    feature: "RANGE_OPERATORS",
    operator: "@>",
    result: booleanResultCodec,
    bind: bindElement,
  })
}

/**
 * True when `range` ends before `other` starts (`<<`).
 *
 * @example
 * ```ts
 * import { rangeBefore } from "sumak/pg"
 *
 * const from = new Date()
 * db.selectFrom("bookings").select("id").where(({ bookings }) => rangeBefore(bookings.during, { from, to: null })).toSQL()
 * // SELECT "id" FROM "bookings" WHERE ("during" << $1::tstzrange)
 * ```
 */
export function rangeBefore<A extends RangeExpression, B extends RangeLike<A>>(
  range: A,
  other: B,
): Expression<Maybe<A | B, boolean>> {
  return compared("range_before", "<<", range, other)
}

/**
 * True when `range` starts after `other` ends (`>>`).
 *
 * @example
 * ```ts
 * import { rangeAfter } from "sumak/pg"
 *
 * const from = new Date()
 * db.selectFrom("bookings").select("id").where(({ bookings }) => rangeAfter(bookings.during, { from, to: null })).toSQL()
 * // SELECT "id" FROM "bookings" WHERE ("during" >> $1::tstzrange)
 * ```
 */
export function rangeAfter<A extends RangeExpression, B extends RangeLike<A>>(
  range: A,
  other: B,
): Expression<Maybe<A | B, boolean>> {
  return compared("range_after", ">>", range, other)
}

/**
 * True when `range` does not end after `other` ends (`&<`).
 *
 * @example
 * ```ts
 * import { rangeNotExtendsRight } from "sumak/pg"
 *
 * const from = new Date()
 * db.selectFrom("bookings").select("id").where(({ bookings }) => rangeNotExtendsRight(bookings.during, { from, to: null })).toSQL()
 * // SELECT "id" FROM "bookings" WHERE ("during" &< $1::tstzrange)
 * ```
 */
export function rangeNotExtendsRight<A extends RangeExpression, B extends RangeLike<A>>(
  range: A,
  other: B,
): Expression<Maybe<A | B, boolean>> {
  return compared("range_overleft", "&<", range, other)
}

/**
 * True when `range` does not start before `other` starts (`&>`).
 *
 * @example
 * ```ts
 * import { rangeNotExtendsLeft } from "sumak/pg"
 *
 * const from = new Date()
 * db.selectFrom("bookings").select("id").where(({ bookings }) => rangeNotExtendsLeft(bookings.during, { from, to: null })).toSQL()
 * // SELECT "id" FROM "bookings" WHERE ("during" &> $1::tstzrange)
 * ```
 */
export function rangeNotExtendsLeft<A extends RangeExpression, B extends RangeLike<A>>(
  range: A,
  other: B,
): Expression<Maybe<A | B, boolean>> {
  return compared("range_overright", "&>", range, other)
}

/**
 * True when the two ranges touch and have no value in common (`-|-`).
 *
 * @example
 * ```ts
 * import { rangeAdjacent } from "sumak/pg"
 *
 * const from = new Date()
 * db.selectFrom("bookings").select("id").where(({ bookings }) => rangeAdjacent(bookings.during, { from, to: null })).toSQL()
 * // SELECT "id" FROM "bookings" WHERE ("during" -|- $1::tstzrange)
 * ```
 */
export function rangeAdjacent<A extends RangeExpression, B extends RangeLike<A>>(
  range: A,
  other: B,
): Expression<Maybe<A | B, boolean>> {
  return compared("range_adjacent", "-|-", range, other)
}

/**
 * The values of both ranges (`+`). PostgreSQL refuses two ranges with a gap between them, because
 * the result is not one range; multiranges have no such limit.
 *
 * @example
 * ```ts
 * import { rangeUnion } from "sumak/pg"
 *
 * db.selectFrom("bookings").select(({ bookings }) => ({ x: rangeUnion(bookings.during, { from: null, to: new Date() }) })).toSQL()
 * // SELECT ("during" + $1::tstzrange) AS "x" FROM "bookings"
 * ```
 */
export function rangeUnion<A extends RangeExpression, B extends SameRangeKind<A>>(
  range: A,
  other: B,
): Expression<Maybe<A | B, NonNullable<Of<A>>>> {
  return ruleCall("range_union", [openOperand(range), openOperand(other)], {
    feature: "RANGE_OPERATORS",
    operator: "+",
    result: "argument",
    bind: bindRange,
  })
}

/**
 * The values the two ranges have in common (`*`); the empty range when there are none.
 *
 * @example
 * ```ts
 * import { rangeIntersection } from "sumak/pg"
 *
 * db.selectFrom("bookings").select(({ bookings }) => ({ x: rangeIntersection(bookings.during, { from: null, to: new Date() }) })).toSQL()
 * // SELECT ("during" * $1::tstzrange) AS "x" FROM "bookings"
 * ```
 */
export function rangeIntersection<A extends RangeExpression, B extends SameRangeKind<A>>(
  range: A,
  other: B,
): Expression<Maybe<A | B, NonNullable<Of<A>>>> {
  return ruleCall("range_intersect", [openOperand(range), openOperand(other)], {
    feature: "RANGE_OPERATORS",
    operator: "*",
    result: "argument",
    bind: bindRange,
  })
}

/**
 * The values of `range` that are not in `other` (`-`). PostgreSQL refuses a difference in two
 * parts, because the result is not one range; multiranges have no such limit.
 *
 * @example
 * ```ts
 * import { rangeDifference } from "sumak/pg"
 *
 * db.selectFrom("bookings").select(({ bookings }) => ({ x: rangeDifference(bookings.during, { from: null, to: new Date() }) })).toSQL()
 * // SELECT ("during" - $1::tstzrange) AS "x" FROM "bookings"
 * ```
 */
export function rangeDifference<A extends RangeExpression, B extends SameRangeKind<A>>(
  range: A,
  other: B,
): Expression<Maybe<A | B, NonNullable<Of<A>>>> {
  return ruleCall("range_minus", [openOperand(range), openOperand(other)], {
    feature: "RANGE_OPERATORS",
    operator: "-",
    result: "argument",
    bind: bindRange,
  })
}

/**
 * The lower end of a range or multirange in `{ mode: "object" }`: null when it is open or the range
 * is empty.
 *
 * @example
 * ```ts
 * import { rangeLower } from "sumak/pg"
 *
 * db.selectFrom("bookings").select(({ bookings }) => ({ at: rangeLower(bookings.during) })).toSQL()
 * // SELECT LOWER("during") AS "at" FROM "bookings"
 * ```
 */
export function rangeLower<
  A extends ExpressionLike<Range<any> | readonly BoundedRange<any>[] | null>,
>(range: A): Expression<RangeEnd<NonNullable<Of<A>>> | null> {
  return ruleCall("lower", [openOperand(range)], {
    feature: "RANGE_OPERATORS",
    result: rangeElementCodec,
  })
}

/**
 * The upper end of a range or multirange in `{ mode: "object" }`: null when it is open or the range
 * is empty.
 *
 * @example
 * ```ts
 * import { rangeUpper } from "sumak/pg"
 *
 * db.selectFrom("bookings").select(({ bookings }) => ({ at: rangeUpper(bookings.during) })).toSQL()
 * // SELECT UPPER("during") AS "at" FROM "bookings"
 * ```
 */
export function rangeUpper<
  A extends ExpressionLike<Range<any> | readonly BoundedRange<any>[] | null>,
>(range: A): Expression<RangeEnd<NonNullable<Of<A>>> | null> {
  return ruleCall("upper", [openOperand(range)], {
    feature: "RANGE_OPERATORS",
    result: rangeElementCodec,
  })
}

/**
 * True when a range or multirange holds no value.
 *
 * @example
 * ```ts
 * import { rangeIsEmpty } from "sumak/pg"
 *
 * db.selectFrom("bookings").select("id").where(({ bookings }) => rangeIsEmpty(bookings.during)).toSQL()
 * // SELECT "id" FROM "bookings" WHERE isempty("during")
 * ```
 */
export function rangeIsEmpty<A extends RangeExpression>(range: A): Expression<Maybe<A, boolean>> {
  return ruleCall("isempty", [openOperand(range)], {
    feature: "RANGE_OPERATORS",
    result: booleanResultCodec,
  })
}
