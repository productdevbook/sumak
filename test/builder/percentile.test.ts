import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { val } from "../../src/query/expression.ts"
import { percentileCont, percentileDisc, sqlFn } from "../../src/query/functions.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    requests: {
      id: serial().primaryKey(),
      region: text().notNull(),
      response_ms: integer().notNull(),
    },
  },
})

describe("PERCENTILE_CONT / PERCENTILE_DISC — PG", () => {
  const db = sumak({ dialect: pgDialect(), schema })

  it("PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY response_ms)", () => {
    const q = db
      .selectFrom("requests")
      .select(({ requests }) => ({
        p50: percentileCont(0.5).withinGroup(requests.response_ms.asc()),
      }))
      .toSQL()
    // Fraction is a numeric literal — printer inlines it (matches what
    // a human would write; PG's planner caches the plan either way).
    expect(q.sql).toContain("PERCENTILE_CONT(0.5)")
    expect(q.sql).toContain('WITHIN GROUP (ORDER BY "response_ms" ASC)')
    expect(q.sql).toContain('AS "p50"')
    expect(q.params).toEqual([])
  })

  it("PERCENTILE_DISC(0.99) WITHIN GROUP (ORDER BY response_ms)", () => {
    const q = db
      .selectFrom("requests")
      .select(({ requests }) => ({
        p99: percentileDisc(0.99).withinGroup(requests.response_ms.asc()),
      }))
      .toSQL()
    expect(q.sql).toContain("PERCENTILE_DISC(0.99)")
    expect(q.sql).toContain('WITHIN GROUP (ORDER BY "response_ms" ASC)')
    expect(q.sql).toContain('AS "p99"')
    expect(q.params).toEqual([])
  })

  it("supports DESC direction in the WITHIN GROUP order list", () => {
    const q = db
      .selectFrom("requests")
      .select(({ requests }) => ({
        p50: percentileCont(0.5).withinGroup(requests.response_ms.desc()),
      }))
      .toSQL()
    expect(q.sql).toContain('WITHIN GROUP (ORDER BY "response_ms" DESC)')
  })

  it("composes with GROUP BY for per-region percentiles", () => {
    const q = db
      .selectFrom("requests")
      .select("region")
      .select(({ requests }) => ({
        p50: percentileCont(0.5).withinGroup(requests.response_ms.asc()),
      }))
      .groupBy("region")
      .toSQL()
    expect(q.sql).toContain('"region"')
    expect(q.sql).toContain("PERCENTILE_CONT(0.5)")
    expect(q.sql).toContain("WITHIN GROUP (ORDER BY")
    expect(q.sql).toContain("GROUP BY")
  })

  it("dashboard p50/p95/p99 — multiple percentiles in one SELECT", () => {
    const q = db
      .selectFrom("requests")
      .select(({ requests }) => ({
        p50: percentileCont(0.5).withinGroup(requests.response_ms.asc()),
        p95: percentileCont(0.95).withinGroup(requests.response_ms.asc()),
        p99: percentileCont(0.99).withinGroup(requests.response_ms.asc()),
      }))
      .toSQL()
    expect(q.sql).toContain('AS "p50"')
    expect(q.sql).toContain('AS "p95"')
    expect(q.sql).toContain('AS "p99"')
    // Three PERCENTILE_CONT calls — each with its own inlined fraction.
    const occurrences = q.sql.match(/PERCENTILE_CONT/g)
    expect(occurrences).toHaveLength(3)
    expect(q.sql).toContain("PERCENTILE_CONT(0.5)")
    expect(q.sql).toContain("PERCENTILE_CONT(0.95)")
    expect(q.sql).toContain("PERCENTILE_CONT(0.99)")
  })

  it("percentileCont without withinGroup still compiles (caller error surfaces at PG)", () => {
    // A bare PERCENTILE_CONT(0.5) is technically grammatical SQL;
    // PG rejects it semantically.
    const q = db
      .selectFrom("requests")
      .select({ p: percentileCont(0.5) })
      .toSQL()
    expect(q.sql).toContain("PERCENTILE_CONT(0.5)")
    expect(q.sql).not.toContain("WITHIN GROUP")
  })
})

describe("PERCENTILE_CONT / PERCENTILE_DISC — MySQL", () => {
  const db = sumak({ dialect: mysqlDialect(), schema })

  it("throws on MySQL, which has no ordered-set aggregates", () => {
    expect(() =>
      db
        .selectFrom("requests")
        .select(({ requests }) => ({
          p50: percentileCont(0.5).withinGroup(requests.response_ms.asc()),
        }))
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("throws on a bare PERCENTILE_CONT on MySQL", () => {
    expect(() =>
      db
        .selectFrom("requests")
        .select({ p: percentileCont(0.5) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})

describe("PERCENTILE_CONT / PERCENTILE_DISC — MSSQL", () => {
  const db = sumak({ dialect: mssqlDialect(), schema })

  it("throws on MSSQL, whose PERCENTILE_DISC is a window function that needs OVER", () => {
    expect(() =>
      db
        .selectFrom("requests")
        .select(({ requests }) => ({
          p50: percentileDisc(0.5).withinGroup(requests.response_ms.asc()),
        }))
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})

describe("PERCENTILE_CONT / PERCENTILE_DISC — SQLite", () => {
  const db = sumak({ dialect: sqliteDialect(), schema })

  it("throws UnsupportedDialectFeatureError on SQLite when WITHIN GROUP is used", () => {
    expect(() =>
      db
        .selectFrom("requests")
        .select(({ requests }) => ({
          p50: percentileCont(0.5).withinGroup(requests.response_ms.asc()),
        }))
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("error message names the feature so callers can grep the matrix", () => {
    try {
      db.selectFrom("requests")
        .select(({ requests }) => ({
          p: percentileCont(0.5).withinGroup(requests.response_ms.asc()),
        }))
        .toSQL()
      expect.fail("should have thrown")
    } catch (e) {
      const err = e as Error
      expect(err.message).toContain("ordered-set aggregates")
    }
  })

  it("a bare PERCENTILE_CONT (no withinGroup) throws too", () => {
    expect(() =>
      db
        .selectFrom("requests")
        .select({ p: percentileCont(0.5) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})

describe("withinGroup composition — independent of percentile helpers", () => {
  const db = sumak({ dialect: pgDialect(), schema })

  it("MODE() WITHIN GROUP (ORDER BY …) — composable on any function", () => {
    // `withinGroup` only attaches the AST clause; it doesn't validate
    // the function name. That keeps the door open for MODE, RANK
    // ordered-set forms, future custom UDF-based ordered aggregates.
    const q = db
      .selectFrom("requests")
      .select({ m: sqlFn("MODE").withinGroup(val(1)) })
      .toSQL()
    expect(q.sql).toContain("MODE() WITHIN GROUP (ORDER BY")
  })
})
