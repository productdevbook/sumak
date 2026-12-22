import { describe, expectTypeOf, it } from "vitest"

import { column } from "../../src/query/expression.ts"
import type { Expression } from "../../src/query/expression.ts"
import * as f from "../../src/query/functions.ts"
import type { RowOf } from "../../src/query/select.ts"
import type { UnnestExpression } from "../../src/query/table-functions.ts"
import { roots } from "./functions-fixture.ts"

const str = column<string>("s")
const strN = column<string | null>("s")
const num = column<number>("n")
const numN = column<number | null>("n")
const bool = column<boolean>("b")
const date = column<Date>("d")
const dateN = column<Date | null>("d")
const tags = column<string[]>("t")
const tagsN = column<string[] | null>("t")

function typeOnly(_check: () => void): void {}

describe("null-aware result types", () => {
  it("aggregates over a group can be null, count never", () => {
    expectTypeOf(f.count()).toEqualTypeOf<Expression<number>>()
    expectTypeOf(f.count(strN, { distinct: true })).toEqualTypeOf<Expression<number>>()
    expectTypeOf(f.sum(num)).toEqualTypeOf<Expression<number | null>>()
    expectTypeOf(f.avg(numN)).toEqualTypeOf<Expression<number | null>>()
    expectTypeOf(f.sum(5)).toEqualTypeOf<Expression<number | null>>()
    expectTypeOf(f.sum(column<bigint>("b"))).toEqualTypeOf<Expression<bigint | null>>()
    expectTypeOf(f.sum(column<bigint | null>("b"))).toEqualTypeOf<Expression<bigint | null>>()
    expectTypeOf(f.sum(column<string | null>("m"))).toEqualTypeOf<Expression<string | null>>()
    expectTypeOf(f.avg(column<bigint>("b"))).toEqualTypeOf<Expression<number | null>>()
    expectTypeOf(f.avg(column<string>("m"))).toEqualTypeOf<Expression<string | null>>()
    expectTypeOf(f.min(num)).toEqualTypeOf<Expression<number | null>>()
    expectTypeOf(f.max(str)).toEqualTypeOf<Expression<string | null>>()
    expectTypeOf(f.stringAgg(str, ",")).toEqualTypeOf<Expression<string | null>>()
    expectTypeOf(f.arrayAgg(num)).toEqualTypeOf<Expression<number[] | null>>()
    expectTypeOf(f.stddev(num)).toEqualTypeOf<Expression<number | null>>()
    expectTypeOf(f.boolAnd(bool)).toEqualTypeOf<Expression<boolean | null>>()
  })

  it("a function of a nullable argument is nullable, of a plain value is not", () => {
    expectTypeOf(f.upper(str)).toEqualTypeOf<Expression<string>>()
    expectTypeOf(f.upper(strN)).toEqualTypeOf<Expression<string | null>>()
    expectTypeOf(f.upper("abc")).toEqualTypeOf<Expression<string>>()
    expectTypeOf(f.length(strN)).toEqualTypeOf<Expression<number | null>>()
    expectTypeOf(f.round(num, 2)).toEqualTypeOf<Expression<number>>()
    expectTypeOf(f.abs(numN)).toEqualTypeOf<Expression<number | null>>()
    expectTypeOf(f.power(num, numN)).toEqualTypeOf<Expression<number | null>>()
    expectTypeOf(f.extract("year", dateN)).toEqualTypeOf<Expression<number | null>>()
    expectTypeOf(f.dateAdd(date, 1, "day")).toEqualTypeOf<Expression<Date>>()
    expectTypeOf(f.regexpLike(strN, "^a")).toEqualTypeOf<Expression<boolean | null>>()
    expectTypeOf(f.regexpMatches(str, "a")).toEqualTypeOf<Expression<string[] | null>>()
  })

  it("concat, greatest and least are null when any argument can be", () => {
    expectTypeOf(f.concat(str, "-", str)).toEqualTypeOf<Expression<string>>()
    expectTypeOf(f.concat(str, strN)).toEqualTypeOf<Expression<string | null>>()
    expectTypeOf(f.greatest(num, 1)).toEqualTypeOf<Expression<number>>()
    expectTypeOf(f.least(numN, 1)).toEqualTypeOf<Expression<number | null>>()
  })

  it("coalesce drops null as soon as one argument cannot be null", () => {
    expectTypeOf(f.coalesce(strN, "none")).toEqualTypeOf<Expression<string>>()
    expectTypeOf(f.coalesce(strN, str)).toEqualTypeOf<Expression<string>>()
    expectTypeOf(f.coalesce(numN, numN, 0)).toEqualTypeOf<Expression<number>>()
    expectTypeOf(f.coalesce(strN, strN)).toEqualTypeOf<Expression<string | null>>()
    expectTypeOf(f.coalesce(numN, num)).toEqualTypeOf<Expression<number>>()
  })

  it("nullif is nullable", () => {
    expectTypeOf(f.nullif(num, 0)).toEqualTypeOf<Expression<number | null>>()
    expectTypeOf(f.nullif(str, "")).toEqualTypeOf<Expression<string | null>>()
  })

  it("CASE is null without an else branch", () => {
    expectTypeOf(f.case_().when(bool, "a").else_("b").end()).toEqualTypeOf<Expression<string>>()
    expectTypeOf(f.case_().when(bool, 1).when(bool, 2).end()).toEqualTypeOf<
      Expression<number | null>
    >()
    expectTypeOf(f.case_().when(bool, str).else_(strN).end()).toEqualTypeOf<
      Expression<string | null>
    >()
    expectTypeOf(f.caseOn(str).when("a", 1).else_(0).end()).toEqualTypeOf<Expression<number>>()
    expectTypeOf(f.caseOn(str).when("a", 1).end()).toEqualTypeOf<Expression<number | null>>()
  })

  it("window functions", () => {
    expectTypeOf(f.rowNumber().over({})).toEqualTypeOf<Expression<number>>()
    expectTypeOf(f.lag(num, 1)).toEqualTypeOf<Expression<number | null>>()
    expectTypeOf(f.lag(num, 1, 0)).toEqualTypeOf<Expression<number>>()
    expectTypeOf(f.lead(strN, 1, "x")).toEqualTypeOf<Expression<string | null>>()
    expectTypeOf(f.firstValue(num)).toEqualTypeOf<Expression<number>>()
    expectTypeOf(f.nthValue(num, 2)).toEqualTypeOf<Expression<number | null>>()
    expectTypeOf(f.sum(num).over({})).toEqualTypeOf<Expression<number | null>>()
  })

  it("arrays and JSON", () => {
    expectTypeOf(f.array([num, 1])).toEqualTypeOf<Expression<number[]>>()
    expectTypeOf(f.arrayAppend(tags, "x")).toEqualTypeOf<Expression<string[]>>()
    expectTypeOf(f.arrayAppend(tagsN, "x")).toEqualTypeOf<Expression<string[] | null>>()
    expectTypeOf(f.arrayLength(tags)).toEqualTypeOf<Expression<number | null>>()
    expectTypeOf(f.unnest(tags)).toEqualTypeOf<UnnestExpression<string>>()
    expectTypeOf(f.unnest(tags)).toExtend<Expression<string>>()
    expectTypeOf(f.jsonBuildObject({ a: str, b: 1 })).toEqualTypeOf<
      Expression<{ a: string; b: number }>
    >()
    expectTypeOf(f.jsonValue<string>(column("j"), "$.a")).toEqualTypeOf<Expression<string | null>>()
    expectTypeOf(f.tuple(num, "x")).toEqualTypeOf<Expression<readonly [number, string]>>()
  })

  it("rows keep the null-awareness", () => {
    const query = roots.pg.selectFrom("events").select(({ events: e }) => ({
      total: f.sum(e.points),
      label: f.coalesce(e.label, "none"),
      shout: f.upper(e.label),
      n: f.count(),
    }))
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{
      total: number | null
      label: string
      shout: string | null
      n: number
    }>()
  })
})

describe("arguments are checked", () => {
  it("refuses an argument of the wrong type", () => {
    typeOnly(() => {
      // @ts-expect-error a number is not a string
      f.upper(num)
      // @ts-expect-error a string is not a number
      f.sum("1.5")
      // @ts-expect-error a boolean cannot be summed
      f.sum(bool)
      // @ts-expect-error a timestamp has no average here
      f.avg(date)
      // @ts-expect-error a string is not a number
      f.round("1.5")
      // @ts-expect-error a boolean is not a string
      f.concat(str, bool)
      // @ts-expect-error the element type must match the array
      f.arrayAppend(tags, 1)
      // @ts-expect-error a string is not an array
      f.arrayLength(str)
      // @ts-expect-error not an EXTRACT field
      f.extract("fortnight", date)
      // @ts-expect-error not an interval unit
      f.dateAdd(date, 1, "fortnight")
      // @ts-expect-error a timestamp is not a number
      f.abs(date)
    })
  })

  it("refuses the wrong number of arguments", () => {
    typeOnly(() => {
      // @ts-expect-error coalesce needs at least one argument
      f.coalesce()
      // @ts-expect-error greatest needs at least two
      f.greatest(1)
      // @ts-expect-error concat needs at least one
      f.concat()
      // @ts-expect-error a default needs an offset
      f.lag(num, undefined, 0)
    })
  })

  it("compares a CASE result by its own type", () => {
    typeOnly(() => {
      const label = f.case_().when(bool, 1).else_(2).end()
      label.eq(1)
      // @ts-expect-error the CASE yields numbers
      label.eq("x")
    })
  })
})
