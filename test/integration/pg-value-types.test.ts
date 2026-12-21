import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { val } from "../../src/query/expression.ts"
import { case_, round, sum } from "../../src/query/functions.ts"
import { doublePrecision, integer, numeric, real, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

const schema = defineSchema({
  tables: {
    vt_rows: {
      id: integer().primaryKey(),
      f8: doublePrecision(),
      f4: real(),
      amount: numeric(20, 10),
      at: timestamp(),
      total: numeric({ mode: "number" }),
    },
  },
})

let pg: PGlite

const connect = () => sumak({ dialect: pgDialect(), schema, driver: pgliteDriver(pg) })

beforeEach(async () => {
  pg = await sharedPglite()
  await pg.exec(
    "CREATE TABLE vt_rows (id int PRIMARY KEY, f8 double precision, f4 real, amount numeric(20, 10), at timestamp, total numeric(30, 10))",
  )
  await pg.exec(
    "INSERT INTO vt_rows VALUES (1, 2.34567, 1.25, 1234567.8901234567), (2, NULL, NULL, NULL)",
  )
})

describe("round() with a precision on PostgreSQL", () => {
  it("rounds a double precision, a real and an integer column to numbers", async () => {
    const rows = await connect()
      .selectFrom("vt_rows")
      .select(({ vt_rows }) => ({
        f8: round(vt_rows.f8, 2),
        f4: round(vt_rows.f4, 1),
        id: round(vt_rows.id, 2),
      }))
      .orderBy("id")
      .many()
    expect(rows).toEqual([
      { f8: 2.35, f4: 1.3, id: 1 },
      { f8: null, f4: null, id: 2 },
    ])
  })
})

describe("round() of a numeric column on PostgreSQL", () => {
  it("keeps every digit it writes, and sums without a binary error", async () => {
    const db = connect()
    await pg.exec("UPDATE vt_rows SET total = 12345678901234567.891 WHERE id = 1")
    await db
      .update("vt_rows")
      .set(({ vt_rows }) => ({ total: round(vt_rows.total, 2) }))
      .where(({ vt_rows }) => vt_rows.id.eq(1))
      .exec()
    const stored = await pg.query("SELECT total::text AS total FROM vt_rows WHERE id = 1")
    expect(stored.rows).toEqual([{ total: "12345678901234567.8900000000" }])
    await pg.exec("UPDATE vt_rows SET total = id / 10.0")
    const row = await db
      .selectFrom("vt_rows")
      .select(({ vt_rows }) => ({ s: sum(round(vt_rows.total, 2)) }))
      .one()
    expect(row).toEqual({ s: 0.3 })
  })
})

describe("val() as an output on PostgreSQL", () => {
  const at = new Date("2026-02-03T04:05:06.000Z")

  it("a select list returns the JavaScript type of the value", async () => {
    const rows = await connect()
      .selectFrom("vt_rows")
      .select({
        one: val(1),
        big: val(3_000_000_000),
        half: val(1.5),
        yes: val(true),
        at: val(at),
        text: val("1"),
        nothing: val(null),
      })
      .where(({ vt_rows }) => vt_rows.id.eq(1))
      .many()
    expect(rows).toEqual([
      { one: 1, big: 3_000_000_000, half: 1.5, yes: true, at, text: "1", nothing: null },
    ])
  })

  it("RETURNING and CASE branches do too", async () => {
    const rows = await connect()
      .update("vt_rows")
      .set({ f8: 3 })
      .where(({ vt_rows }) => vt_rows.id.lte(2))
      .returning(({ vt_rows }) => ({
        id: vt_rows.id,
        one: val(1),
        first: case_().when(vt_rows.id.eq(1), true).else_(false).end(),
      }))
      .many()
    expect(rows.toSorted((a, b) => a.id - b.id)).toEqual([
      { id: 1, one: 1, first: true },
      { id: 2, one: 1, first: false },
    ])
  })

  it("the rows of an INSERT ... SELECT keep the type of the column they go into", async () => {
    const db = connect()
    await pg.exec("SET TIME ZONE 'Asia/Tokyo'")
    try {
      await db
        .insertInto("vt_rows")
        .fromSelect(
          ["id", "at"],
          db
            .selectFrom("vt_rows")
            .select({ id: val(3), at: val(at) })
            .where(({ vt_rows }) => vt_rows.id.eq(1)),
        )
        .exec()
      const { rows } = await pg.query("SELECT at::text AS at FROM vt_rows WHERE id = 3")
      expect(rows).toEqual([{ at: "2026-02-03 04:05:06" }])
    } finally {
      await pg.exec("RESET TIME ZONE")
    }
  })

  it("a UNION with a timestamp column keeps the times of both", async () => {
    const db = connect()
    await pg.exec("SET TIME ZONE 'Asia/Tokyo'")
    try {
      await pg.exec("UPDATE vt_rows SET at = '2026-02-03 04:05:06' WHERE id = 1")
      const rows = await db
        .selectFrom("vt_rows")
        .select("at")
        .where(({ vt_rows }) => vt_rows.id.eq(1))
        .unionAll(
          db
            .selectFrom("vt_rows")
            .select({ at: val(at as Date | null) })
            .where(({ vt_rows }) => vt_rows.id.eq(1)),
        )
        .many()
      expect(rows).toEqual([{ at }, { at }])
    } finally {
      await pg.exec("RESET TIME ZONE")
    }
  })
})
