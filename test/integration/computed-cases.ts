import { expect } from "vitest"

import type { Dialect } from "../../src/dialect/types.ts"
import type { Driver } from "../../src/driver/types.ts"
import { ResultDecodeError } from "../../src/errors.ts"
import { and, exists, scalar } from "../../src/query/expression.ts"
import {
  avg,
  case_,
  coalesce,
  count,
  dateAdd,
  denseRank,
  extract,
  firstValue,
  lag,
  lead,
  max,
  min,
  now,
  ntile,
  nullif,
  rank,
  rowNumber,
  sum,
} from "../../src/query/functions.ts"
import { bigint, boolean, integer, numeric, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    cv_rows: {
      id: integer().primaryKey(),
      n: integer(),
      big: bigint().notNull(),
      amount: numeric(10, 2).notNull(),
      at: timestamp().notNull(),
      flag: boolean().notNull(),
    },
  },
})

const numbers = defineSchema({
  tables: {
    cv_rows: { id: integer().primaryKey(), big: bigint({ mode: "number" }).notNull() },
  },
})

const BIG = 9007199254740993n
const FIRST = new Date("2024-05-06T07:08:09.000Z")
const SECOND = new Date("2024-06-07T08:09:10.000Z")

const TYPES = {
  pg: { at: "timestamp", flag: "boolean", yes: "true", no: "false" },
  mysql: { at: "datetime", flag: "boolean", yes: "1", no: "0" },
  sqlite: { at: "text", flag: "integer", yes: "1", no: "0" },
  mssql: { at: "datetime2(3)", flag: "bit", yes: "1", no: "0" },
} as const

/** The statements that make the table the cases read. */
export function computedTable(dialect: keyof typeof TYPES): string[] {
  const { at, flag, yes, no } = TYPES[dialect]
  const stored = (date: Date): string =>
    dialect === "sqlite" ? date.toISOString() : date.toISOString().slice(0, 19).replace("T", " ")
  return [
    "DROP TABLE IF EXISTS cv_rows",
    `CREATE TABLE cv_rows (id int NOT NULL PRIMARY KEY, n int, big bigint NOT NULL, amount numeric(10, 2) NOT NULL, at ${at} NOT NULL, flag ${flag} NOT NULL)`,
    `INSERT INTO cv_rows (id, n, big, amount, at, flag) VALUES (1, 1, ${BIG}, 10.50, '${stored(FIRST)}', ${yes}), (2, NULL, 2, 20.50, '${stored(SECOND)}', ${no})`,
  ]
}

export interface ComputedTarget {
  readonly dialect: Dialect
  readonly driver: Driver
}

const connect = (target: ComputedTarget) => sumak({ ...target, schema })

/** What each case reads from a database, the same on every one. */
export const COMPUTED_CASES: Readonly<Record<string, (target: ComputedTarget) => Promise<void>>> = {
  "window functions have the type they say": async (target) => {
    const rows = await connect(target)
      .selectFrom("cv_rows")
      .select(({ cv_rows: r }) => {
        const byId = { orderBy: [r.id.asc()] }
        return {
          id: r.id,
          number: rowNumber().over(byId),
          rank: rank().over(byId),
          dense: denseRank().over(byId),
          half: ntile(2).over(byId),
          all: count().over({}),
          top: max(r.big).over({}),
          before: lag(r.big).over(byId),
          next: lead(r.at).over(byId),
          first: firstValue(r.flag).over(byId),
        }
      })
      .orderBy("id")
      .many()
    const same = { all: 2, top: BIG, first: true }
    expect(rows).toEqual([
      { id: 1, number: 1, rank: 1, dense: 1, half: 1, before: null, next: SECOND, ...same },
      { id: 2, number: 2, rank: 2, dense: 2, half: 2, before: BIG, next: null, ...same },
    ])
  },

  "sum() and avg() follow their column": async (target) => {
    const totals = await connect(target)
      .selectFrom("cv_rows")
      .select(({ cv_rows: r }) => ({
        n: sum(r.id),
        big: sum(r.big),
        money: sum(r.amount),
        meanBig: avg(r.big),
        mean: avg(r.amount),
      }))
      .one()
    expect(totals).toEqual({
      n: 3,
      big: BIG + 2n,
      money: "31.00",
      meanBig: expect.any(Number),
      mean: expect.stringMatching(/^15\.50*$/),
    })
    await expect(
      sumak({ ...target, schema: numbers })
        .selectFrom("cv_rows")
        .select(({ cv_rows: r }) => ({ big: sum(r.big) }))
        .many(),
    ).rejects.toThrow(ResultDecodeError)
  },

  "a value is encoded for a computed column": async (target) => {
    const db = connect(target)
    const source = db.selectFrom("cv_rows").select("id", "big", "amount", "at", "flag")
    const derived = db.selectFrom(source.as("d")).select("id")
    const first = [{ id: 1 }]
    expect(await derived.where(({ d }) => d.big.eq(BIG)).many()).toEqual(first)
    expect(await derived.where(({ d }) => d.amount.eq("10.50")).many()).toEqual(first)
    expect(await derived.where(({ d }) => d.at.eq(FIRST)).many()).toEqual(first)
    expect(await derived.where(({ d }) => d.flag.eq(true)).many()).toEqual(first)
    expect(
      await derived.where(({ d }) => d.at.between(FIRST, new Date(FIRST.getTime() + 1))).many(),
    ).toEqual(first)

    const totals = db
      .selectFrom("cv_rows")
      .select(({ cv_rows: r }) => ({ id: r.id, top: max(r.big), last: max(r.at) }))
      .groupBy("id")
    const cte = db.with("totals", totals).selectFrom("totals").select("id")
    expect(await cte.where(({ totals: t }) => t.top.in([BIG, 7n])).many()).toEqual(first)
    expect(await cte.where(({ totals: t }) => t.last.lt(SECOND)).many()).toEqual(first)

    const grouped = db.selectFrom("cv_rows").select("id").groupBy("id")
    expect(await grouped.having(({ cv_rows: r }) => max(r.big).eq(BIG)).many()).toEqual(first)
    expect(await grouped.having(({ cv_rows: r }) => sum(r.big).gt(5n)).many()).toEqual(first)
    expect(await grouped.having(({ cv_rows: r }) => sum(r.amount).lt("11.00")).many()).toEqual(
      first,
    )
    expect(await grouped.having(({ cv_rows: r }) => min(r.at).lt(SECOND)).many()).toEqual(first)

    const rows = db.selectFrom("cv_rows").select("id")
    expect(await rows.where(({ cv_rows: r }) => coalesce(r.flag, false).eq(true)).many()).toEqual(
      first,
    )
    expect(await rows.where(({ cv_rows: r }) => coalesce(r.big, 0n).eq(BIG)).many()).toEqual(first)
    expect(await rows.where(({ cv_rows: r }) => nullif(r.big, 2n).eq(BIG)).many()).toEqual(first)
    expect(await rows.where(({ cv_rows: r }) => nullif(r.at, SECOND).isNull()).many()).toEqual([
      { id: 2 },
    ])
    const smallest = db.selectFrom("cv_rows", "o").select(({ o }) => ({ at: min(o.at) }))
    expect(
      await rows.where(({ cv_rows: r }) => and(r.id.eq(1), scalar(smallest).eq(FIRST))).many(),
    ).toEqual(first)
  },

  "operators, CASE and dates have the type they say": async (target) => {
    const db = connect(target)
    const rows = await db
      .selectFrom("cv_rows")
      .select(({ cv_rows: r }) => ({
        id: r.id,
        large: r.big.gt(5n),
        missing: r.n.isNull(),
        any: exists(db.selectFrom("cv_rows", "o").select("id")),
        sum: r.n.add(1),
        known: case_().when(r.n.isNull(), false).else_(true).end(),
        month: extract("month", r.at),
        later: dateAdd(r.at, 1, "day"),
      }))
      .orderBy("id")
      .many()
    const day = 24 * 60 * 60 * 1000
    expect(rows).toEqual([
      {
        id: 1,
        large: true,
        missing: false,
        any: true,
        sum: 2,
        known: true,
        month: 5,
        later: new Date(FIRST.getTime() + day),
      },
      {
        id: 2,
        large: false,
        missing: true,
        any: true,
        sum: null,
        known: false,
        month: 6,
        later: new Date(SECOND.getTime() + day),
      },
    ])
    const row = await db
      .selectFrom("cv_rows")
      .select(() => ({ at: now() }))
      .first()
    expect(row!.at).toBeInstanceOf(Date)
  },
}
