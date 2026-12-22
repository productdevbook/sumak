import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { column } from "../../src/query/expression.ts"
import { firstValue, lastValue, nthValue } from "../../src/query/functions.ts"
import { integer, real, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { sharedPglite } from "../integration/shared-pglite.ts"

const schema = defineSchema({
  tables: {
    ticks: {
      id: serial().primaryKey(),
      symbol: text().notNull(),
      ts: integer().notNull(),
      price: real().notNull(),
    },
  },
})

const price = column<number>("price")
const symbol = column<string>("symbol")
const ts = column<number>("ts")
const unboundedBoth = {
  kind: "ROWS",
  start: { type: "unbounded_preceding" },
  end: { type: "unbounded_following" },
} as const

// ─── firstValue — all four dialects ───────────────────────────────────

describe("firstValue(expr)", () => {
  it("emits FIRST_VALUE(...) OVER (...) on PG", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("ticks")
      .select({
        opening: firstValue(price).over({ partitionBy: [symbol], orderBy: [ts.asc()] }),
      })
      .toSQL()
    expect(q.sql).toContain('FIRST_VALUE("price") OVER')
    expect(q.sql).toContain('PARTITION BY "symbol"')
    expect(q.sql).toContain('ORDER BY "ts"')
  })

  it("emits FIRST_VALUE(...) OVER (...) on MySQL", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db
      .selectFrom("ticks")
      .select({
        opening: firstValue(price).over({ partitionBy: [symbol], orderBy: [ts.asc()] }),
      })
      .toSQL()
    expect(q.sql).toContain("FIRST_VALUE(`price`) OVER")
  })

  it("emits FIRST_VALUE(...) OVER (...) on SQLite", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    const q = db
      .selectFrom("ticks")
      .select({
        opening: firstValue(price).over({ partitionBy: [symbol], orderBy: [ts.asc()] }),
      })
      .toSQL()
    expect(q.sql).toContain('FIRST_VALUE("price") OVER')
  })

  it("emits FIRST_VALUE(...) OVER (...) on MSSQL", () => {
    const db = sumak({ dialect: mssqlDialect(), schema })
    const q = db
      .selectFrom("ticks")
      .select({
        opening: firstValue(price).over({ partitionBy: [symbol], orderBy: [ts.asc()] }),
      })
      .toSQL()
    expect(q.sql).toContain("FIRST_VALUE([price]) OVER")
  })

  it("bare firstValue() without over() throws at print time", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    expect(() =>
      db
        .selectFrom("ticks")
        .select({ opening: firstValue(price) })
        .toSQL(),
    ).toThrow(/FIRST_VALUE is a window function/)
  })

  it("binds a raw JS value as a parameter", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("ticks")
      .select({ opening: firstValue(42).over({ orderBy: [ts.asc()] }) })
      .toSQL()
    expect(q.sql).toContain("FIRST_VALUE($1::int4) OVER")
    expect(q.params).toEqual([42])
  })
})

// ─── lastValue — all four dialects ────────────────────────────────────

describe("lastValue(expr)", () => {
  it("emits LAST_VALUE(...) OVER (...) on PG", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("ticks")
      .select({
        closing: lastValue(price).over({
          partitionBy: [symbol],
          orderBy: [ts.asc()],
          frame: unboundedBoth,
        }),
      })
      .toSQL()
    expect(q.sql).toContain('LAST_VALUE("price") OVER')
    expect(q.sql).toContain("ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING")
  })

  it("emits LAST_VALUE(...) OVER (...) on MySQL", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db
      .selectFrom("ticks")
      .select({
        closing: lastValue(price).over({ partitionBy: [symbol], orderBy: [ts.asc()] }),
      })
      .toSQL()
    expect(q.sql).toContain("LAST_VALUE(`price`) OVER")
  })

  it("emits LAST_VALUE(...) OVER (...) on SQLite", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    const q = db
      .selectFrom("ticks")
      .select({
        closing: lastValue(price).over({ partitionBy: [symbol], orderBy: [ts.asc()] }),
      })
      .toSQL()
    expect(q.sql).toContain('LAST_VALUE("price") OVER')
  })

  it("emits LAST_VALUE(...) OVER (...) on MSSQL", () => {
    const db = sumak({ dialect: mssqlDialect(), schema })
    const q = db
      .selectFrom("ticks")
      .select({
        closing: lastValue(price).over({ partitionBy: [symbol], orderBy: [ts.asc()] }),
      })
      .toSQL()
    expect(q.sql).toContain("LAST_VALUE([price]) OVER")
  })

  it("bare lastValue() without over() throws at print time", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    expect(() =>
      db
        .selectFrom("ticks")
        .select({ closing: lastValue(price) })
        .toSQL(),
    ).toThrow(/LAST_VALUE is a window function/)
  })
})

// ─── nthValue — PG / MySQL / SQLite; MSSQL refusal ────────────────────

describe("nthValue(expr, n)", () => {
  it("emits NTH_VALUE(expr, n) OVER (...) on PG", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("ticks")
      .select({
        third: nthValue(price, 3).over({ partitionBy: [symbol], orderBy: [ts.asc()] }),
      })
      .toSQL()
    expect(q.sql).toContain('NTH_VALUE("price", 3) OVER')
  })

  it("emits NTH_VALUE on MySQL", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db
      .selectFrom("ticks")
      .select({
        third: nthValue(price, 3).over({ partitionBy: [symbol], orderBy: [ts.asc()] }),
      })
      .toSQL()
    expect(q.sql).toContain("NTH_VALUE(`price`, 3) OVER")
  })

  it("emits NTH_VALUE on SQLite", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    const q = db
      .selectFrom("ticks")
      .select({
        third: nthValue(price, 3).over({ partitionBy: [symbol], orderBy: [ts.asc()] }),
      })
      .toSQL()
    expect(q.sql).toContain('NTH_VALUE("price", 3) OVER')
  })

  it("throws on MSSQL (NTH_VALUE has no T-SQL equivalent)", () => {
    const db = sumak({ dialect: mssqlDialect(), schema })
    expect(() =>
      db
        .selectFrom("ticks")
        .select({
          third: nthValue(price, 3).over({ partitionBy: [symbol], orderBy: [ts.asc()] }),
        })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("error message on MSSQL names the NTH_VALUE feature label", () => {
    const db = sumak({ dialect: mssqlDialect(), schema })
    try {
      db.selectFrom("ticks")
        .select({
          third: nthValue(price, 3).over({ partitionBy: [symbol], orderBy: [ts.asc()] }),
        })
        .toSQL()
      expect.fail("should have thrown")
    } catch (e) {
      const err = e as Error
      expect(err.message).toContain("NTH_VALUE")
    }
  })

  it("bare nthValue() without over() throws at print time", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    expect(() =>
      db
        .selectFrom("ticks")
        .select({ third: nthValue(price, 3) })
        .toSQL(),
    ).toThrow(/NTH_VALUE is a window function/)
  })

  it("binds a raw JS value for expr as a parameter", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("ticks")
      .select({ third: nthValue(42, 3).over({ orderBy: [ts.asc()] }) })
      .toSQL()
    expect(q.sql).toContain("NTH_VALUE($1::int4, 3) OVER")
    expect(q.params).toEqual([42])
  })
})

// ─── PGlite roundtrip — firstValue / lastValue / nthValue ─────────────

describe("Window-value functions — PGlite roundtrip", () => {
  let pglite: PGlite

  beforeEach(async () => {
    pglite = await sharedPglite()
    await pglite.exec(`
      CREATE TABLE ticks (
        id SERIAL PRIMARY KEY,
        symbol TEXT NOT NULL,
        ts INTEGER NOT NULL,
        price REAL NOT NULL
      );

      INSERT INTO ticks (symbol, ts, price) VALUES
        ('AAPL', 1, 100.0),
        ('AAPL', 2, 110.0),
        ('AAPL', 3, 105.0),
        ('AAPL', 4, 115.0),
        ('AAPL', 5, 120.0);
    `)
  })

  it("firstValue returns the opening price for the partition", async () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("ticks")
      .select("id", "price", "ts")
      .select({
        opening: firstValue(price).over({ partitionBy: [symbol], orderBy: [ts.asc()] }),
      })
      .orderBy("ts")
      .toSQL()

    const result = await pglite.query<{ id: number; price: number; opening: number }>(
      q.sql,
      q.params as any[],
    )
    // The opening price (first row in the AAPL partition by ts) is 100.0
    // for every row.
    expect(result.rows.map((r) => Number(r.opening))).toEqual([100, 100, 100, 100, 100])
  })

  it("lastValue with unbounded frame returns the closing price", async () => {
    const db = sumak({ dialect: pgDialect(), schema })
    // Need explicit unbounded-both frame — default RANGE PRECEDING-CURRENT
    // would make LAST_VALUE return the current row's value.
    const q = db
      .selectFrom("ticks")
      .select("id", "price", "ts")
      .select({
        closing: lastValue(price).over({
          partitionBy: [symbol],
          orderBy: [ts.asc()],
          frame: unboundedBoth,
        }),
      })
      .orderBy("ts")
      .toSQL()

    const result = await pglite.query<{ id: number; price: number; closing: number }>(
      q.sql,
      q.params as any[],
    )
    // The closing price (last row in the AAPL partition by ts) is 120.0
    // for every row.
    expect(result.rows.map((r) => Number(r.closing))).toEqual([120, 120, 120, 120, 120])
  })

  it("nthValue picks the Nth value (3rd) from each partition", async () => {
    const db = sumak({ dialect: pgDialect(), schema })
    // Use an unbounded-both frame so NTH_VALUE sees the whole partition.
    const q = db
      .selectFrom("ticks")
      .select("id", "price", "ts")
      .select({
        third: nthValue(price, 3).over({
          partitionBy: [symbol],
          orderBy: [ts.asc()],
          frame: unboundedBoth,
        }),
      })
      .orderBy("ts")
      .toSQL()

    const result = await pglite.query<{ id: number; price: number; third: number | null }>(
      q.sql,
      q.params as any[],
    )
    // The 3rd row's price (ts=3) is 105.0 — same value for every row in
    // the partition because the frame is the whole partition.
    expect(result.rows.map((r) => (r.third == null ? null : Number(r.third)))).toEqual([
      105, 105, 105, 105, 105,
    ])
  })
})
