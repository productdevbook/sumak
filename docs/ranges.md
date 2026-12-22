# Ranges

`sumak/pg` has the range and multirange types of PostgreSQL, their operators and their functions. A range column is text by default, such as `[1,5)`. With `{ mode: "object" }` it is an object:

```ts
import { defineSchema, defineTable, serial, sumak } from "sumak"
import { pgDialect, rangeContainsElement, rangeLower, rangeOverlaps, tstzrange } from "sumak/pg"

const schema = defineSchema({
  tables: {
    bookings: defineTable(
      "bookings",
      { id: serial().primaryKey(), during: tstzrange({ mode: "object" }).notNull() },
      {
        constraints: {
          excludes: [{ name: "no_overlap", elements: [{ expr: "during", operator: "&&" }] }],
        },
      },
    ),
  },
})
// PostgreSQL: CONSTRAINT "no_overlap" EXCLUDE USING gist ("during" WITH &&)

const db = sumak({ dialect: pgDialect(), schema })
const from = new Date("2024-01-01T00:00:00Z")

db.selectFrom("bookings")
  .select("id")
  .where(({ bookings }) => rangeOverlaps(bookings.during, { from, to: null }))
  .toSQL()
// SELECT "id" FROM "bookings" WHERE ("during" && $1::tstzrange)
// params: ["[2024-01-01T00:00:00.000Z,)"]

db.selectFrom("bookings")
  .select(({ bookings }) => ({ start: rangeLower(bookings.during) }))
  .where(({ bookings }) => rangeContainsElement(bookings.during, from))
  .toSQL()
// SELECT LOWER("during") AS "start" FROM "bookings" WHERE ("during" @> $1::timestamptz)
// params: ["2024-01-01T00:00:00.000Z"]
```

The exclusion constraint makes PostgreSQL refuse a booking that overlaps another one.

## Values

A range reads as `{ from, to, bounds }`, or as `{ empty: true }`: test `empty` first. An end that is `null` is open. When you write one, `bounds` is `"[)"` unless you say otherwise: `from` belongs to the range and `to` does not.

| Factory                    | An end is               | Multirange                           |
| -------------------------- | ----------------------- | ------------------------------------ |
| `int4range()`              | `number`                | `int4multirange()`                   |
| `int8range()`              | `bigint`                | `int8multirange()`                   |
| `numrange()`               | `string`                | `nummultirange()`                    |
| `tsrange()`, `tstzrange()` | `Date`                  | `tsmultirange()`, `tstzmultirange()` |
| `daterange()`              | `string` `"YYYY-MM-DD"` | `datemultirange()`                   |

- A multirange in object mode is an array of ranges.
- PostgreSQL stores integer and date ranges as `[)`, whatever bounds you wrote.
- An end that is `infinity` throws in object mode. Use text mode for such a column.

## Operators and functions

| Function                                                  | Prints           | True when, or result                              |
| --------------------------------------------------------- | ---------------- | ------------------------------------------------- |
| `rangeOverlaps(a, b)`                                     | `&&`             | they share a point                                |
| `rangeContains(a, b)`, `rangeContainedBy(a, b)`           | `@>`, `<@`       | one lies in the other                             |
| `rangeContainsElement(a, value)`                          | `@>`             | the value lies in the range                       |
| `rangeBefore(a, b)`, `rangeAfter(a, b)`                   | `<<`, `>>`       | `a` lies wholly before or after `b`               |
| `rangeNotExtendsRight(a, b)`, `rangeNotExtendsLeft(a, b)` | `&<`, `&>`       | `a` ends no later, or starts no earlier, than `b` |
| `rangeAdjacent(a, b)`                                     | `-\|-`           | they touch and do not overlap                     |
| `rangeUnion`, `rangeIntersection`, `rangeDifference`      | `+`, `*`, `-`    | a range; PostgreSQL refuses a union with a gap    |
| `rangeLower(a)`, `rangeUpper(a)`                          | `LOWER`, `UPPER` | the end, `null` when it is open; object mode only |
| `rangeIsEmpty(a)`                                         | `isempty`        | the range holds no point                          |

The second argument is a value, a column or a subquery. A `gist` index on the column serves the operators that compare.
