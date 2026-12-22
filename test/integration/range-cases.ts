import { beforeAll, describe, expect, it } from "vitest"

import { generateDDL } from "../../src/builder/ddl/db.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import type { Driver } from "../../src/driver/types.ts"
import { generateSchemaCode, introspectPg } from "../../src/introspect/index.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import type { Expression } from "../../src/query/expression.ts"
import {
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
} from "../../src/query/ranges.ts"
import { integer } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import {
  datemultirange,
  daterange,
  int4multirange,
  int4range,
  int8multirange,
  int8range,
  nummultirange,
  numrange,
  tsmultirange,
  tsrange,
  tstzmultirange,
  tstzrange,
} from "../../src/schema/pg-types.ts"
import type { Range, RangeInput } from "../../src/schema/range.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

const object = { mode: "object" } as const
const schema = defineSchema({
  tables: {
    rng_values: {
      id: integer().primaryKey(),
      i4: int4range(object),
      i8: int8range(object),
      num: numrange(object),
      ts: tsrange(object),
      tstz: tstzrange(object),
      day: daterange(object),
      i4s: int4multirange(object),
      i8s: int8multirange(object),
      nums: nummultirange(object),
      tss: tsmultirange(object),
      tstzs: tstzmultirange(object),
      days: datemultirange(object),
      plain: tstzrange(),
      plains: int4multirange(),
      list: int4range(object).array(),
    },
    rng_rooms: { id: integer().primaryKey() },
    rng_bookings: defineTable(
      "rng_bookings",
      {
        id: integer().primaryKey(),
        roomId: integer().notNull(),
        during: tstzrange(object).notNull(),
      },
      {
        indexes: [{ name: "rng_bookings_during", columns: ["during"], using: "gist" }],
      },
    ),
  },
  relations: ({ many }) => ({
    rng_rooms: { bookings: many("rng_bookings", { from: "id", to: "roomId" }) },
  }),
})

const day = (n: number) => new Date(Date.UTC(2024, 0, n))
const between = (a: number | null, b: number | null) => ({
  from: a === null ? null : day(a),
  to: b === null ? null : day(b),
  bounds: "[)" as const,
})

export function rangeCases(open: () => { dialect: Dialect<"pg">; driver: Driver }): void {
  const db = () => sumak({ ...open(), schema })

  beforeAll(async () => {
    for (const q of generateDDL(db())) await open().driver.execute(q.sql, q.params)
    await db()
      .insertInto("rng_rooms")
      .values([{ id: 1 }, { id: 2 }])
      .exec()
    await db()
      .insertInto("rng_bookings")
      .values([
        { id: 1, roomId: 1, during: between(1, 5) },
        { id: 2, roomId: 1, during: between(5, 8) },
        { id: 3, roomId: 2, during: between(20, null) },
      ])
      .exec()
  })

  describe("ranges as objects", () => {
    it("every type comes back as it was written, in the form PostgreSQL keeps", async () => {
      const row = await db()
        .insertInto("rng_values")
        .values({
          id: 1,
          i4: { from: 1, to: 5, bounds: "[]" },
          i8: { from: 9007199254740993n, to: null },
          num: { from: "1.50", to: "2.5", bounds: "(]" },
          ts: between(1, 2),
          tstz: { from: null, to: day(2), bounds: "()" },
          day: { from: "2024-01-01", to: "2024-01-31", bounds: "[]" },
          i4s: [
            { from: 1, to: 3 },
            { from: 2, to: 4 },
            { from: 8, to: null },
          ],
          i8s: [],
          nums: [{ from: 1, to: 2 }],
          tss: [between(1, 2)],
          tstzs: [between(1, 2), between(4, null)],
          days: [{ from: "2024-01-01", to: "2024-01-02" }],
          plain: "empty",
          plains: "{[1,3)}",
          list: [{ from: 1, to: 2 }, { empty: true }, null],
        })
        .returningAll()
        .one()
      expect(row).toEqual({
        id: 1,
        i4: { from: 1, to: 6, bounds: "[)" },
        i8: { from: 9007199254740993n, to: null, bounds: "[)" },
        num: { from: "1.50", to: "2.5", bounds: "(]" },
        ts: between(1, 2),
        tstz: { from: null, to: day(2), bounds: "()" },
        day: { from: "2024-01-01", to: "2024-02-01", bounds: "[)" },
        i4s: [
          { from: 1, to: 4, bounds: "[)" },
          { from: 8, to: null, bounds: "[)" },
        ],
        i8s: [],
        nums: [{ from: "1", to: "2", bounds: "[)" }],
        tss: [between(1, 2)],
        tstzs: [between(1, 2), between(4, null)],
        days: [{ from: "2024-01-01", to: "2024-01-02", bounds: "[)" }],
        plain: "empty",
        plains: "{[1,3)}",
        list: [{ from: 1, to: 2, bounds: "[)" }, { empty: true }, null],
      })
    })

    it("the empty and the unbounded range are told apart", async () => {
      const rows = await db()
        .insertInto("rng_values")
        .values([
          { id: 2, tstz: { empty: true } },
          { id: 3, tstz: { from: null, to: null } },
          { id: 4, tstz: null },
          { id: 5, tstz: { from: day(1), to: day(1) } },
        ])
        .returning("id", "tstz")
        .many()
      expect(rows).toEqual([
        { id: 2, tstz: { empty: true } },
        { id: 3, tstz: { from: null, to: null, bounds: "()" } },
        { id: 4, tstz: null },
        { id: 5, tstz: { empty: true } },
      ])
    })

    it("an exclusion constraint refuses an overlap", async () => {
      const slots = defineSchema({
        tables: {
          rng_slots: defineTable(
            "rng_slots",
            { id: integer().primaryKey(), during: tstzrange(object).notNull() },
            {
              constraints: {
                excludes: [
                  { name: "rng_no_overlap", elements: [{ expr: "during", operator: "&&" }] },
                ],
              },
            },
          ),
        },
      })
      const on = sumak({ ...open(), schema: slots })
      for (const q of generateDDL(on)) await open().driver.execute(q.sql, q.params)
      await on
        .insertInto("rng_slots")
        .values({ id: 1, during: between(1, 5) })
        .exec()
      await expect(
        on
          .insertInto("rng_slots")
          .values({ id: 2, during: between(4, 6) })
          .exec(),
      ).rejects.toMatchObject({ kind: "check", constraint: "rng_no_overlap" })
      await open().driver.execute("DROP TABLE rng_slots", [])
    })

    it("a value equals the column", async () => {
      const row = await db()
        .selectFrom("rng_bookings")
        .select("id")
        .where(({ rng_bookings }) => rng_bookings.during.eq(between(5, 8)))
        .one()
      expect(row).toEqual({ id: 2 })
    })

    it("a relation carries them", async () => {
      const rooms = await db()
        .selectFrom("rng_rooms")
        .select("id")
        .with({
          bookings: {
            select: ["id", "during"],
            orderBy: ({ bookings }) => bookings.id.asc(),
          },
        })
        .orderBy("id")
        .many()
      expect(rooms).toEqual([
        {
          id: 1,
          bookings: [
            { id: 1, during: between(1, 5) },
            { id: 2, during: between(5, 8) },
          ],
        },
        { id: 2, bookings: [{ id: 3, during: between(20, null) }] },
      ])
    })
  })

  describe("range operators", () => {
    type Predicate = (range: Expression<Range<Date>>, other: RangeInput<Date>) => Expression<any>
    const cases: [string, Predicate, RangeInput<Date>, number[]][] = [
      ["&&", rangeOverlaps, between(4, 6), [1, 2]],
      ["@>", rangeContains, between(21, 22), [3]],
      ["<@", rangeContainedBy, between(1, 10), [1, 2]],
      ["<<", rangeBefore, between(6, 7), [1]],
      [">>", rangeAfter, between(1, 5), [2, 3]],
      ["&<", rangeNotExtendsRight, between(1, 8), [1, 2]],
      ["&>", rangeNotExtendsLeft, between(5, 6), [2, 3]],
      ["-|-", rangeAdjacent, between(8, 9), [2]],
    ]
    it.each(cases)("%s answers as PostgreSQL defines it", async (_operator, fn, value, ids) => {
      const rows = await db()
        .selectFrom("rng_bookings")
        .select("id")
        .where(({ rng_bookings }) => fn(rng_bookings.during, value))
        .orderBy("id")
        .many()
      expect(rows.map((row) => row.id)).toEqual(ids)
    })

    it("take a multirange, one value and an empty range", async () => {
      const count = async (where: (during: Expression<Range<Date>>) => Expression<boolean>) =>
        (
          await db()
            .selectFrom("rng_bookings")
            .select("id")
            .where(({ rng_bookings }) => where(rng_bookings.during))
            .many()
        ).length
      expect(await count((r) => rangeOverlaps(r, [between(1, 2), between(21, 22)]))).toBe(2)
      expect(await count((r) => rangeContainsElement(r, day(5)))).toBe(1)
      expect(await count((r) => rangeOverlaps(r, { empty: true }))).toBe(0)
      expect(await count((r) => rangeContains(r, { empty: true }))).toBe(3)
    })

    it("the set operations and the ends decode like the column", async () => {
      const row = await db()
        .selectFrom("rng_bookings")
        .select(({ rng_bookings: { during } }) => ({
          union: rangeUnion(during, between(5, 9)),
          both: rangeIntersection(during, between(3, 9)),
          none: rangeIntersection(during, between(7, 9)),
          rest: rangeDifference(during, between(3, 9)),
          lower: rangeLower(during),
          upper: rangeUpper(during),
          noLower: rangeLower(rangeIntersection(during, between(7, 9))),
          isEmpty: rangeIsEmpty(during),
        }))
        .where(({ rng_bookings }) => rng_bookings.id.eq(1))
        .one()
      expect(row).toEqual({
        union: between(1, 9),
        both: between(3, 5),
        none: { empty: true },
        rest: between(1, 3),
        lower: day(1),
        upper: day(5),
        noLower: null,
        isEmpty: false,
      })
    })

    it("the ends of every subtype have the type of its column", async () => {
      const row = await db()
        .selectFrom("rng_values")
        .select(({ rng_values: v }) => ({
          i4: rangeUpper(v.i4),
          i8: rangeLower(v.i8),
          num: rangeLower(v.num),
          ts: rangeLower(v.ts),
          day: rangeLower(v.day),
          days: rangeUpper(v.days),
        }))
        .where(({ rng_values }) => rng_values.id.eq(1))
        .one()
      expect(row).toEqual({
        i4: 6,
        i8: 9007199254740993n,
        num: "1.50",
        ts: day(1),
        day: "2024-01-01",
        days: "2024-01-02",
      })
    })
  })

  describe("the live schema", () => {
    it("reads every range type back by its factory", async () => {
      const code = generateSchemaCode(await introspectPg(open().driver))
      expect(code).toContain("i4: int4range()")
      expect(code).toContain("i4s: int4multirange()")
      expect(code).toContain("tstzs: tstzmultirange()")
      expect(code).not.toContain("customType")
    })

    it("has no step for the schema that made it, in either mode", async () => {
      const live = await readLiveSchema(db(), schema)
      expect(diffSchemas(live.before, schema)).toEqual([])
    })
  })
}
