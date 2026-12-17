import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import type { FrameExclude, FrameKind } from "../../src/ast/nodes.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { column } from "../../src/query/expression.ts"
import { sum } from "../../src/query/functions.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { sharedPglite } from "../integration/shared-pglite.ts"

const schema = defineSchema({
  tables: {
    events: {
      id: serial().primaryKey(),
      user_id: integer().notNull(),
      bucket: text().notNull(),
      amount: integer().notNull(),
    },
  },
})

const pg = sumak({ dialect: pgDialect(), schema })
const my = sumak({ dialect: mysqlDialect(), schema })
const sl = sumak({ dialect: sqliteDialect(), schema })
const ms = sumak({ dialect: mssqlDialect(), schema })

const amount = column<number>("amount")
const id = column<number>("id")
const bucket = column<string>("bucket")
const userId = column<number>("user_id")

const toCurrent = { type: "current_row" } as const
const fromStart = { type: "unbounded_preceding" } as const
const toEnd = { type: "unbounded_following" } as const

function running(
  kind: FrameKind,
  end: typeof toCurrent | typeof toEnd,
  exclude?: FrameExclude,
  by: typeof id | typeof bucket = id,
  partition = false,
) {
  return {
    running: sum(amount).over({
      ...(partition ? { partitionBy: [userId] } : {}),
      orderBy: [by.asc()],
      frame: { kind, start: fromStart, end, ...(exclude ? { exclude } : {}) },
    }),
  }
}

describe("Window frame EXCLUDE clause — SQL output", () => {
  describe("PostgreSQL emits each EXCLUDE option", () => {
    it("EXCLUDE CURRENT ROW", () => {
      const q = pg
        .selectFrom("events")
        .select(running("ROWS", toCurrent, "current_row", id, true))
        .toSQL()
      expect(q.sql).toContain(
        "ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW EXCLUDE CURRENT ROW",
      )
      expect(q.sql).toContain('PARTITION BY "user_id"')
    })

    it("EXCLUDE GROUP", () => {
      const q = pg
        .selectFrom("events")
        .select(running("ROWS", toEnd, "group", bucket))
        .toSQL()
      expect(q.sql).toContain(
        "ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING EXCLUDE GROUP",
      )
    })

    it("EXCLUDE TIES", () => {
      const q = pg
        .selectFrom("events")
        .select(running("RANGE", toEnd, "ties", bucket))
        .toSQL()
      expect(q.sql).toContain(
        "RANGE BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING EXCLUDE TIES",
      )
    })

    it("EXCLUDE NO OTHERS (explicit form)", () => {
      const q = pg
        .selectFrom("events")
        .select(running("ROWS", toCurrent, "no_others"))
        .toSQL()
      expect(q.sql).toContain("ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW EXCLUDE NO OTHERS")
    })

    it("composes with GROUPS frame kind", () => {
      const q = pg
        .selectFrom("events")
        .select(running("GROUPS", toCurrent, "current_row", bucket))
        .toSQL()
      expect(q.sql).toContain(
        "GROUPS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW EXCLUDE CURRENT ROW",
      )
    })
  })

  describe("SQLite emits all four EXCLUDE options", () => {
    it("EXCLUDE CURRENT ROW", () => {
      const q = sl
        .selectFrom("events")
        .select(running("ROWS", toCurrent, "current_row"))
        .toSQL()
      expect(q.sql).toContain(
        "ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW EXCLUDE CURRENT ROW",
      )
    })

    it("EXCLUDE GROUP", () => {
      const q = sl
        .selectFrom("events")
        .select(running("ROWS", toEnd, "group", bucket))
        .toSQL()
      expect(q.sql).toContain("EXCLUDE GROUP")
    })

    it("EXCLUDE TIES", () => {
      const q = sl
        .selectFrom("events")
        .select(running("RANGE", toEnd, "ties", bucket))
        .toSQL()
      expect(q.sql).toContain("EXCLUDE TIES")
    })
  })

  describe("MySQL rejects EXCLUDE — UnsupportedDialectFeatureError", () => {
    it("EXCLUDE CURRENT ROW throws", () => {
      const q = my.selectFrom("events").select(running("ROWS", toCurrent, "current_row"))
      expect(() => q.toSQL()).toThrow(UnsupportedDialectFeatureError)
      expect(() => q.toSQL()).toThrow(/EXCLUDE frame clause/)
    })

    it("plain frame without EXCLUDE still works", () => {
      const q = my.selectFrom("events").select(running("ROWS", toCurrent)).toSQL()
      expect(q.sql).toContain("ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW")
      expect(q.sql).not.toContain("EXCLUDE")
    })
  })

  describe("MSSQL rejects EXCLUDE — UnsupportedDialectFeatureError", () => {
    it("EXCLUDE GROUP throws", () => {
      const q = ms.selectFrom("events").select(running("ROWS", toCurrent, "group"))
      expect(() => q.toSQL()).toThrow(UnsupportedDialectFeatureError)
      expect(() => q.toSQL()).toThrow(/EXCLUDE frame clause/)
    })

    it("plain ROWS frame without EXCLUDE still works", () => {
      const q = ms.selectFrom("events").select(running("ROWS", toCurrent)).toSQL()
      expect(q.sql).toContain("ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW")
      expect(q.sql).not.toContain("EXCLUDE")
    })
  })
})

describe("Window frame EXCLUDE — PGlite roundtrip", () => {
  let pglite: PGlite

  beforeEach(async () => {
    pglite = await sharedPglite()
    await pglite.exec(`
      CREATE TABLE events (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        bucket TEXT NOT NULL,
        amount INTEGER NOT NULL
      );

      INSERT INTO events (user_id, bucket, amount) VALUES
        (1, 'a',  10),
        (1, 'a',  20),
        (1, 'b',  30),
        (1, 'b',  40),
        (1, 'c',  50);
    `)
  })

  type Row = { id: number; amount: number; running: number | null }

  it("EXCLUDE CURRENT ROW removes the current row from the cumulative sum", async () => {
    // Without EXCLUDE: cumulative sums are 10, 30, 60, 100, 150.
    // With EXCLUDE CURRENT ROW: 0 (or NULL), 10, 30, 60, 100.
    const baseline = pg
      .selectFrom("events")
      .select("id", "amount")
      .select(running("ROWS", toCurrent))
      .orderBy("id")
      .toSQL()

    const excluded = pg
      .selectFrom("events")
      .select("id", "amount")
      .select(running("ROWS", toCurrent, "current_row"))
      .orderBy("id")
      .toSQL()

    const baseRows = await pglite.query<Row>(baseline.sql, baseline.params as unknown[])
    const exRows = await pglite.query<Row>(excluded.sql, excluded.params as unknown[])

    expect(baseRows.rows.map((r) => Number(r.running))).toEqual([10, 30, 60, 100, 150])
    // First excluded row has no other rows in its frame, so SUM is NULL.
    expect(exRows.rows[0]!.running).toBeNull()
    // Subsequent rows match the previous baseline value (current row drops out).
    expect(exRows.rows.slice(1).map((r) => Number(r.running))).toEqual([10, 30, 60, 100])
  })

  it("EXCLUDE GROUP drops peers (rows with equal ORDER BY keys)", async () => {
    // Ordering by `bucket` makes rows 1/2 peers (bucket='a'), rows 3/4
    // peers (bucket='b'), row 5 alone (bucket='c').
    // RANGE BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING covers
    // every row (= 150). EXCLUDE GROUP drops the row's own peer group:
    //   bucket='a' peers (10+20=30) -> excluded -> 150 - 30 = 120
    //   bucket='b' peers (30+40=70) -> excluded -> 150 - 70 = 80
    //   bucket='c' (50)             -> excluded -> 150 - 50 = 100
    const q = pg
      .selectFrom("events")
      .select("id", "bucket", "amount")
      .select(running("RANGE", toEnd, "group", bucket))
      .orderBy("id")
      .toSQL()

    const result = await pglite.query<{ id: number; running: number }>(q.sql, q.params as unknown[])
    const byId = Object.fromEntries(result.rows.map((r) => [r.id, Number(r.running)]))
    expect(byId).toEqual({ 1: 120, 2: 120, 3: 80, 4: 80, 5: 100 })
  })

  it("EXCLUDE TIES keeps the current row, drops only peers", async () => {
    // Same setup as EXCLUDE GROUP, but the current row stays. So row 1
    // (bucket='a', amount=10) keeps its 10 + everything outside its
    // peer group (30+40+50 = 120) = 130. Row 2 keeps its 20 + 120 = 140.
    const q = pg
      .selectFrom("events")
      .select("id", "bucket", "amount")
      .select(running("RANGE", toEnd, "ties", bucket))
      .orderBy("id")
      .toSQL()

    const result = await pglite.query<{ id: number; running: number }>(q.sql, q.params as unknown[])
    const byId = Object.fromEntries(result.rows.map((r) => [r.id, Number(r.running)]))
    expect(byId).toEqual({ 1: 130, 2: 140, 3: 110, 4: 120, 5: 150 })
  })
})
