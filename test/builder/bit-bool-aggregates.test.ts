import type { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeEach, describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { bitAnd, bitOr, bitXor, boolAnd, boolOr } from "../../src/pg.ts"
import { column } from "../../src/query/expression.ts"
import { boolean, integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { sharedPglite } from "../integration/shared-pglite.ts"

const schema = defineSchema({
  tables: {
    flags: {
      id: serial().primaryKey(),
      region: text().notNull(),
      mask: integer().notNull(),
      passed: boolean().notNull(),
    },
  },
})

const mask = column<number>("mask")
const passed = column<boolean>("passed")

// ─── BIT_AND / BIT_OR — happy path ────────────────────────────────────

describe("bitAnd(expr) — supported dialects", () => {
  it("emits BIT_AND on PG", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("flags")
      .select({ common: bitAnd(mask) })
      .toSQL()
    expect(q.sql).toContain('BIT_AND("mask")')
    expect(q.sql).toContain('AS "common"')
  })

  it("emits BIT_AND on MySQL with backticks", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db
      .selectFrom("flags")
      .select({ common: bitAnd(mask) })
      .toSQL()
    expect(q.sql).toContain("BIT_AND(`mask`)")
  })

  it("throws on SQLite, which has no BIT_AND", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    expect(() =>
      db
        .selectFrom("flags")
        .select({ v: bitAnd(mask) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("uppercases BIT_AND (STANDARD_FUNCTIONS path)", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("flags")
      .select({ common: bitAnd(mask) })
      .toSQL()
    expect(q.sql).toMatch(/BIT_AND\(/)
    expect(q.sql).not.toMatch(/bit_and\(/)
  })

  it("composes with GROUP BY for per-region common-bits mask", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("flags")
      .select("region")
      .select({ common: bitAnd(mask) })
      .groupBy("region")
      .toSQL()
    expect(q.sql).toContain('GROUP BY "region"')
    expect(q.sql).toContain('BIT_AND("mask")')
  })

  it("binds a raw JS value as a parameter", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("flags")
      .select({ v: bitAnd(42) })
      .toSQL()
    expect(q.sql).toContain("BIT_AND($1)")
    expect(q.params).toEqual([42])
  })
})

describe("bitOr(expr) — supported dialects", () => {
  it("emits BIT_OR on PG", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("flags")
      .select({ union: bitOr(mask) })
      .toSQL()
    expect(q.sql).toContain('BIT_OR("mask")')
  })

  it("emits BIT_OR on MySQL", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db
      .selectFrom("flags")
      .select({ u: bitOr(mask) })
      .toSQL()
    expect(q.sql).toContain("BIT_OR(`mask`)")
  })

  it("throws on SQLite, which has no BIT_OR", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    expect(() =>
      db
        .selectFrom("flags")
        .select({ v: bitOr(mask) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})

// ─── BIT_AND / BIT_OR — MSSQL refusal ─────────────────────────────────

describe("BIT_AND / BIT_OR — MSSQL refusal", () => {
  // MSSQL has no `BIT_AND` / `BIT_OR` aggregates — T-SQL exposes only
  // the per-row bitwise operators (`&`, `|`, `^`), no multi-row reduction.
  const db = sumak({ dialect: mssqlDialect(), schema })

  it("BIT_AND throws UnsupportedDialectFeatureError on MSSQL", () => {
    expect(() =>
      db
        .selectFrom("flags")
        .select({ common: bitAnd(mask) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("BIT_OR throws on MSSQL", () => {
    expect(() =>
      db
        .selectFrom("flags")
        .select({ u: bitOr(mask) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("error message names the BIT_AND / BIT_OR feature label", () => {
    try {
      db.selectFrom("flags")
        .select({ common: bitAnd(mask) })
        .toSQL()
      expect.fail("should have thrown")
    } catch (e) {
      const err = e as Error
      expect(err.message).toContain("BIT_AND / BIT_OR")
    }
  })
})

// ─── BIT_XOR — MySQL only ─────────────────────────────────────────────

describe("bitXor(expr) — PG and MySQL", () => {
  it("emits BIT_XOR on MySQL", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db
      .selectFrom("flags")
      .select({ parity: bitXor(mask) })
      .toSQL()
    expect(q.sql).toContain("BIT_XOR(`mask`)")
  })

  it("emits BIT_XOR on PG", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("flags")
      .select({ parity: bitXor(mask) })
      .toSQL()
    expect(q.sql).toContain('BIT_XOR("mask")')
  })

  it("throws on SQLite", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    expect(() =>
      db
        .selectFrom("flags")
        .select({ parity: bitXor(mask) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("throws on MSSQL", () => {
    const db = sumak({ dialect: mssqlDialect(), schema })
    expect(() =>
      db
        .selectFrom("flags")
        .select({ parity: bitXor(mask) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})

// ─── BOOL_AND / BOOL_OR — happy path ──────────────────────────────────

describe("boolAnd(expr) — supported dialects", () => {
  it("emits BOOL_AND on PG", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("flags")
      .select({ allPassed: boolAnd(passed) })
      .toSQL()
    expect(q.sql).toContain('BOOL_AND("passed")')
    expect(q.sql).toContain('AS "allPassed"')
  })

  it("throws on SQLite, which has no BOOL_AND", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    expect(() =>
      db
        .selectFrom("flags")
        .select({ v: boolAnd(passed) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("composes with GROUP BY for per-region all-passed flag", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("flags")
      .select("region")
      .select({ allPassed: boolAnd(passed) })
      .groupBy("region")
      .toSQL()
    expect(q.sql).toContain('GROUP BY "region"')
    expect(q.sql).toContain('BOOL_AND("passed")')
  })
})

describe("boolOr(expr) — supported dialects", () => {
  it("emits BOOL_OR on PG", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("flags")
      .select({ anyPassed: boolOr(passed) })
      .toSQL()
    expect(q.sql).toContain('BOOL_OR("passed")')
  })

  it("throws on SQLite, which has no BOOL_OR", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    expect(() =>
      db
        .selectFrom("flags")
        .select({ v: boolOr(passed) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})

// ─── BOOL_AND / BOOL_OR — MySQL / MSSQL refusal ───────────────────────

describe("BOOL_AND / BOOL_OR — MySQL refusal", () => {
  // MySQL's `BIT_AND` / `BIT_OR` are bitwise, not boolean — no
  // BOOL_AND/BOOL_OR built-in. Workaround is MIN/MAX on the implicitly
  // coerced 0/1 TINYINT.
  const db = sumak({ dialect: mysqlDialect(), schema })

  it("BOOL_AND throws on MySQL", () => {
    expect(() =>
      db
        .selectFrom("flags")
        .select({ allPassed: boolAnd(passed) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("BOOL_OR throws on MySQL", () => {
    expect(() =>
      db
        .selectFrom("flags")
        .select({ anyPassed: boolOr(passed) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("error message names the BOOL_AND / BOOL_OR feature label", () => {
    try {
      db.selectFrom("flags")
        .select({ allPassed: boolAnd(passed) })
        .toSQL()
      expect.fail("should have thrown")
    } catch (e) {
      const err = e as Error
      expect(err.message).toContain("BOOL_AND / BOOL_OR")
    }
  })
})

describe("BOOL_AND / BOOL_OR — MSSQL refusal", () => {
  const db = sumak({ dialect: mssqlDialect(), schema })

  it("BOOL_AND throws on MSSQL", () => {
    expect(() =>
      db
        .selectFrom("flags")
        .select({ allPassed: boolAnd(passed) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("BOOL_OR throws on MSSQL", () => {
    expect(() =>
      db
        .selectFrom("flags")
        .select({ anyPassed: boolOr(passed) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})

// ─── PGlite roundtrip — BIT_AND / BIT_OR / BOOL_AND / BOOL_OR ─────────

describe("BIT/BOOL aggregates — PGlite roundtrip", () => {
  let pglite: PGlite

  beforeEach(async () => {
    pglite = await sharedPglite()
    await pglite.exec(`
      CREATE TABLE flags (
        id SERIAL PRIMARY KEY,
        region TEXT NOT NULL,
        mask INTEGER NOT NULL,
        passed BOOLEAN NOT NULL
      );

      INSERT INTO flags (region, mask, passed) VALUES
        ('us', 0b0111, TRUE),
        ('us', 0b0101, TRUE),
        ('us', 0b1101, FALSE),
        ('eu', 0b1110, TRUE),
        ('eu', 0b1010, TRUE);
    `)
  })

  afterAll(async () => {
    await pglite.close()
  })

  it("BIT_AND folds to the common-bits mask per region", async () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("flags")
      .select("region")
      .select({ common: bitAnd(mask) })
      .groupBy("region")
      .orderBy("region")
      .toSQL()

    const result = await pglite.query<{ region: string; common: number }>(q.sql, q.params as any[])
    const byRegion = Object.fromEntries(result.rows.map((r) => [r.region, Number(r.common)]))
    // us: 0b0111 & 0b0101 & 0b1101 = 0b0101 = 5
    // eu: 0b1110 & 0b1010 = 0b1010 = 10
    expect(byRegion).toEqual({ us: 5, eu: 10 })
  })

  it("BIT_OR folds to the union-bits mask per region", async () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("flags")
      .select("region")
      .select({ union_mask: bitOr(mask) })
      .groupBy("region")
      .orderBy("region")
      .toSQL()

    const result = await pglite.query<{ region: string; union_mask: number }>(
      q.sql,
      q.params as any[],
    )
    const byRegion = Object.fromEntries(result.rows.map((r) => [r.region, Number(r.union_mask)]))
    // us: 0b0111 | 0b0101 | 0b1101 = 0b1111 = 15
    // eu: 0b1110 | 0b1010 = 0b1110 = 14
    expect(byRegion).toEqual({ us: 15, eu: 14 })
  })

  it("BOOL_AND returns TRUE iff every row passed", async () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("flags")
      .select("region")
      .select({ allPassed: boolAnd(passed) })
      .groupBy("region")
      .orderBy("region")
      .toSQL()

    const result = await pglite.query<{ region: string; allPassed: boolean }>(
      q.sql,
      q.params as any[],
    )
    const byRegion = Object.fromEntries(result.rows.map((r) => [r.region, r.allPassed]))
    // us: one row has passed=FALSE → BOOL_AND = FALSE
    // eu: both rows passed=TRUE → BOOL_AND = TRUE
    expect(byRegion).toEqual({ us: false, eu: true })
  })

  it("BOOL_OR returns TRUE iff at least one row passed", async () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("flags")
      .select("region")
      .select({ anyPassed: boolOr(passed) })
      .groupBy("region")
      .orderBy("region")
      .toSQL()

    const result = await pglite.query<{ region: string; anyPassed: boolean }>(
      q.sql,
      q.params as any[],
    )
    const byRegion = Object.fromEntries(result.rows.map((r) => [r.region, r.anyPassed]))
    expect(byRegion).toEqual({ us: true, eu: true })
  })
})
