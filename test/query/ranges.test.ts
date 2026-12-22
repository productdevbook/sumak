import { describe, expect, expectTypeOf, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import {
  InvalidExpressionError,
  InvalidParameterError,
  UnsupportedDialectFeatureError,
} from "../../src/errors.ts"
import * as core from "../../src/index.ts"
import { multiTenant, placeholder, scalar } from "../../src/index.ts"
import * as mssqlEntry from "../../src/mssql.ts"
import * as mysqlEntry from "../../src/mysql.ts"
import * as pgEntry from "../../src/pg.ts"
import {
  int4range,
  int8range,
  pgDialect,
  rangeAdjacent,
  rangeAfter,
  rangeBefore,
  rangeContainedBy,
  rangeContains,
  rangeContainsElement,
  rangeDifference,
  rangeIntersection,
  rangeIsEmpty,
  rangeLower,
  rangeNotExtendsLeft,
  rangeNotExtendsRight,
  rangeOverlaps,
  rangeUnion,
  rangeUpper,
  tstzmultirange,
  tstzrange,
} from "../../src/pg.ts"
import type { Range, RangeInput } from "../../src/pg.ts"
import type { Expression } from "../../src/query/expression.ts"
import { integer, serial, text, timestamptz } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import * as sqliteEntry from "../../src/sqlite.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    bookings: {
      id: serial().primaryKey(),
      stay: tstzrange({ mode: "object" }).notNull(),
      maybeStay: tstzrange({ mode: "object" }),
      freeTimes: tstzmultirange({ mode: "object" }).notNull(),
      plainStay: tstzrange().notNull(),
      seats: int4range({ mode: "object" }).notNull(),
      ids: int8range({ mode: "object" }).notNull(),
      paidAt: timestamptz().notNull(),
      note: text(),
      tenantId: integer(),
    },
    rooms: { id: serial().primaryKey(), openHours: tstzrange({ mode: "object" }).notNull() },
  },
})
const db = sumak({ dialect: pgDialect(), schema })
const from = new Date("2024-01-01T00:00:00.000Z")
const to = new Date("2024-02-01T00:00:00.000Z")
const wire = "[2024-01-01T00:00:00.000Z,2024-02-01T00:00:00.000Z)"
const sqlOf = (query: { toSQL(): { sql: string; params: readonly unknown[] } }) => {
  const { sql, params } = query.toSQL()
  return [sql, params]
}

type RangeFn = (range: Expression<Range<Date>>, other: RangeInput<Date>) => Expression<any>
type EndFn = (range: Expression<Range<Date>>) => Expression<any>

const predicates: Record<string, readonly [RangeFn, string]> = {
  rangeOverlaps: [rangeOverlaps, "&&"],
  rangeContains: [rangeContains, "@>"],
  rangeContainedBy: [rangeContainedBy, "<@"],
  rangeBefore: [rangeBefore, "<<"],
  rangeAfter: [rangeAfter, ">>"],
  rangeNotExtendsRight: [rangeNotExtendsRight, "&<"],
  rangeNotExtendsLeft: [rangeNotExtendsLeft, "&>"],
  rangeAdjacent: [rangeAdjacent, "-|-"],
}
const setOperations: Record<string, readonly [RangeFn, string]> = {
  rangeUnion: [rangeUnion, "+"],
  rangeIntersection: [rangeIntersection, "*"],
  rangeDifference: [rangeDifference, "-"],
}
const ends: readonly EndFn[] = [rangeLower, rangeUpper, rangeIsEmpty]

describe("a range operator", () => {
  it.each(Object.entries({ ...predicates, ...setOperations }))(
    "%s binds the value with the type of the column",
    (_name, [fn, operator]) => {
      expect(
        sqlOf(
          db
            .selectFrom("bookings")
            .select(({ bookings }) => ({ x: fn(bookings.stay, { from, to }) })),
        ),
      ).toEqual([`SELECT ("stay" ${operator} $1::tstzrange) AS "x" FROM "bookings"`, [wire]])
    },
  )

  it("takes a multirange where PostgreSQL has the operator for both", () => {
    expect(
      sqlOf(
        db
          .selectFrom("bookings")
          .select("id")
          .where(({ bookings }) => rangeOverlaps(bookings.stay, [{ from, to }]))
          .where(({ bookings }) => rangeContains(bookings.freeTimes, { from, to }))
          .where(({ bookings }) => rangeContainedBy(bookings.stay, bookings.freeTimes)),
      ),
    ).toEqual([
      'SELECT "id" FROM "bookings" WHERE ((("stay" && $1::tstzmultirange) AND ("free_times" @> $2::tstzrange)) AND ("stay" <@ "free_times"))',
      [`{${wire}}`, wire],
    ])
  })

  it("binds text as it is for a column in text mode", () => {
    expect(
      sqlOf(
        db
          .selectFrom("bookings")
          .select("id")
          .where(({ bookings }) => rangeOverlaps(bookings.plainStay, "[2024-01-01,)"))
          .where(({ bookings }) => rangeOverlaps(bookings.plainStay, "{[2024-01-01,)}"))
          .where(({ bookings }) => rangeContainsElement(bookings.plainStay, "2024-01-01"))
          .where(({ bookings }) => rangeContainsElement(bookings.plainStay, from)),
      ),
    ).toEqual([
      'SELECT "id" FROM "bookings" WHERE (((("plain_stay" && $1::tstzrange) AND ("plain_stay" && $2::tstzmultirange)) AND ("plain_stay" @> $3::timestamptz)) AND ("plain_stay" @> $4::timestamptz))',
      ["[2024-01-01,)", "{[2024-01-01,)}", "2024-01-01", "2024-01-01T00:00:00.000Z"],
    ])
  })

  it("rangeContainsElement takes a value of the ends or a column of that type", () => {
    expect(
      sqlOf(
        db
          .selectFrom("bookings")
          .select("id")
          .where(({ bookings }) => rangeContainsElement(bookings.stay, bookings.paidAt))
          .where(({ bookings }) => rangeContainsElement(bookings.seats, 4))
          .where(({ bookings }) => rangeContainsElement(bookings.ids, 9007199254740993n)),
      ),
    ).toEqual([
      'SELECT "id" FROM "bookings" WHERE ((("stay" @> "paid_at") AND ("seats" @> $1::integer)) AND ("ids" @> $2::bigint))',
      [4, "9007199254740993"],
    ])
  })

  it("nests: the type of a column goes through the set operations", () => {
    expect(
      sqlOf(
        db
          .selectFrom("bookings")
          .select("id")
          .where(({ bookings }) =>
            rangeIsEmpty(
              rangeIntersection(rangeUnion(bookings.stay, { from, to }), { from, to: null }),
            ),
          )
          .where(({ bookings }) =>
            rangeIntersection(bookings.stay, { from, to }).eq({ from, to, bounds: "[)" }),
          ),
      ),
    ).toEqual([
      'SELECT "id" FROM "bookings" WHERE (isempty((("stay" + $1::tstzrange) * $2::tstzrange)) AND (("stay" * $3::tstzrange) = $4))',
      [wire, "[2024-01-01T00:00:00.000Z,)", wire, wire],
    ])
  })

  it("knows the column of a joined table, a CTE and a derived table", () => {
    const hours = db.selectFrom("rooms").select(({ rooms }) => ({ open: rooms.openHours }))
    expect(
      sqlOf(
        db
          .selectFrom(hours.as("h"))
          .select(({ h }) => ({ x: rangeOverlaps(h.open, { from, to }) })),
      ),
    ).toEqual([
      'SELECT ("open" && $1::tstzrange) AS "x" FROM (SELECT "open_hours" AS "open" FROM "rooms") AS "h"',
      [wire],
    ])
  })

  it("binds in an update and a delete", () => {
    expect(
      sqlOf(
        db
          .update("bookings")
          .set(({ bookings }) => ({ stay: rangeUnion(bookings.stay, { from, to }) }))
          .where(({ bookings }) => rangeAdjacent(bookings.stay, { from, to })),
      ),
    ).toEqual([
      'UPDATE "bookings" SET "stay" = ("stay" + $1::tstzrange) WHERE ("stay" -|- $2::tstzrange)',
      [wire, wire],
    ])
    expect(
      sqlOf(
        db.deleteFrom("bookings").where(({ bookings }) => rangeBefore(bookings.stay, { from, to })),
      ),
    ).toEqual(['DELETE FROM "bookings" WHERE ("stay" << $1::tstzrange)', [wire]])
  })

  it("takes a placeholder, encoded when it is filled", () => {
    const query = db
      .selectFrom("bookings")
      .select("id")
      .where(({ bookings }) => rangeOverlaps(bookings.stay, placeholder("during")))
      .toCompiled<{ during: Range<Date> }>()
    expect(query({ during: { from, to, bounds: "[)" } })).toEqual({
      sql: 'SELECT "id" FROM "bookings" WHERE ("stay" && $1::tstzrange)',
      params: [wire],
    })
    expect(() => query({ during: "[1,2)" as never })).toThrow(InvalidParameterError)
  })

  it("refuses a value no column gives a type", () => {
    expect(() =>
      db
        .selectFrom("bookings")
        .select("id")
        .where(({ bookings }) => rangeOverlaps(bookings.note, "[1,2)"))
        .toSQL(),
    ).toThrow(InvalidExpressionError)
  })

  it("a subquery as an argument is filtered by the plugins", () => {
    const scoped = sumak({
      dialect: pgDialect(),
      schema,
      plugins: [multiTenant({ tables: ["bookings"], column: "tenantId", tenantId: 7 })],
    })
    const other = scoped.selectFrom("bookings").select("stay").limit(1)
    expect(
      sqlOf(
        scoped
          .selectFrom("rooms")
          .select("id")
          .where(({ rooms }) => rangeOverlaps(rooms.openHours, scalar(other))),
      ),
    ).toEqual([
      'SELECT "id" FROM "rooms" WHERE ("open_hours" && (SELECT "stay" FROM "bookings" WHERE ("tenant_id" = $1) LIMIT $2))',
      [7, 1],
    ])
  })
})

describe("the ends of a range", () => {
  it("print lower() and upper()", () => {
    expect(
      sqlOf(
        db.selectFrom("bookings").select(({ bookings }) => ({
          a: rangeLower(bookings.stay),
          b: rangeUpper(bookings.freeTimes),
          c: rangeIsEmpty(bookings.stay),
        })),
      ),
    ).toEqual([
      'SELECT LOWER("stay") AS "a", UPPER("free_times") AS "b", isempty("stay") AS "c" FROM "bookings"',
      [],
    ])
  })
})

describe("the types", () => {
  it("follow the column", () => {
    db.selectFrom("bookings").select(({ bookings }) => {
      expectTypeOf(rangeOverlaps(bookings.stay, { from, to })).toEqualTypeOf<Expression<boolean>>()
      expectTypeOf(rangeOverlaps(bookings.maybeStay, { from, to })).toEqualTypeOf<
        Expression<boolean | null>
      >()
      expectTypeOf(rangeIntersection(bookings.stay, { from, to })).toEqualTypeOf<
        Expression<Range<Date>>
      >()
      expectTypeOf(rangeLower(bookings.stay)).toEqualTypeOf<Expression<Date | null>>()
      expectTypeOf(rangeUpper(bookings.ids)).toEqualTypeOf<Expression<bigint | null>>()
      void (() => {
        // @ts-expect-error the ends of the column are dates
        rangeOverlaps(bookings.stay, { from: 1, to: 2 })
        // @ts-expect-error an open end is written as null
        rangeOverlaps(bookings.stay, { from })
        // @ts-expect-error a column in object mode takes no text
        rangeOverlaps(bookings.stay, "[1,2)")
        // @ts-expect-error a column in text mode takes no object
        rangeOverlaps(bookings.plainStay, { from, to })
        // @ts-expect-error a union takes two ranges or two multiranges
        rangeUnion(bookings.stay, [{ from, to }])
        // @ts-expect-error the element of a range of integers is a number
        rangeContainsElement(bookings.seats, from)
        // @ts-expect-error an integer column is no range
        rangeOverlaps(bookings.id, { from: 1, to: 2 })
        // @ts-expect-error the ends of a column in text mode have no known type
        rangeLower(bookings.plainStay)
      })
      return { id: bookings.id }
    })
  })
})

describe("the other databases", () => {
  it.each([
    ["mysql", mysqlDialect()],
    ["sqlite", sqliteDialect()],
    ["mssql", mssqlDialect()],
  ] as const)("%s refuses every range function by name", (_name, dialect) => {
    const on = sumak({ dialect: dialect as Dialect, schema })
    for (const [fn] of [...Object.values(predicates), ...Object.values(setOperations)]) {
      const build = () =>
        on
          .selectFrom("bookings")
          .select(({ bookings }) => ({ x: fn(bookings.stay, { from, to }) }))
          .toSQL()
      expect(build).toThrow(UnsupportedDialectFeatureError)
      expect(build).toThrow("range operators")
    }
    for (const fn of ends) {
      expect(() =>
        on
          .selectFrom("bookings")
          .select(({ bookings }) => ({ x: fn(bookings.stay) }))
          .toSQL(),
      ).toThrow(UnsupportedDialectFeatureError)
    }
  })

  it("their entries do not export them", () => {
    const names = [
      ...Object.keys(predicates),
      ...Object.keys(setOperations),
      "rangeContainsElement",
      "rangeLower",
      "rangeUpper",
      "rangeIsEmpty",
    ]
    for (const name of names) {
      expect(typeof (pgEntry as Record<string, unknown>)[name], name).toBe("function")
      for (const other of [core, mysqlEntry, sqliteEntry, mssqlEntry]) {
        expect(name in other, name).toBe(false)
      }
    }
  })
})
