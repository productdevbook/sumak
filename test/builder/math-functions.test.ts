import { describe, expect, it } from "vitest"

import type { FunctionCallNode, SelectNode } from "../../src/ast/nodes.ts"
import { createSelectNode } from "../../src/ast/nodes.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import {
  cos,
  degrees,
  exp,
  ln,
  log,
  pi,
  power,
  radians,
  sign,
  sin,
  sqrt,
  tan,
} from "../../src/pg.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { SqlitePrinter } from "../../src/printer/sqlite.ts"
import { column, val } from "../../src/query/expression.ts"
import { numeric, real, serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    measurements: {
      id: serial().primaryKey(),
      x: real().notNull(),
      y: real().notNull(),
      angle: real().notNull(),
      amount: numeric().notNull(),
    },
  },
})

const x = column<number>("x")
const y = column<number>("y")
const angle = column<number>("angle")

// ─── power ───────────────────────────────────────────────────────────────

describe("power(base, exponent)", () => {
  it("emits POWER(base, exponent) on PG", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("measurements")
      .select({ sq: power(x, val(2)) })
      .toSQL()
    expect(q.sql).toContain(`POWER("x", $1)`)
    expect(q.params).toEqual([2])
  })

  it("emits POWER on MySQL with backtick identifiers", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db
      .selectFrom("measurements")
      .select({ sq: power(x, val(2)) })
      .toSQL()
    expect(q.sql).toContain("POWER(`x`, ?)")
  })

  it("emits POWER on SQLite", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    const q = db
      .selectFrom("measurements")
      .select({ sq: power(x, val(2)) })
      .toSQL()
    expect(q.sql).toContain(`POWER("x", ?)`)
  })

  it("emits POWER on MSSQL", () => {
    const db = sumak({ dialect: mssqlDialect(), schema })
    const q = db
      .selectFrom("measurements")
      .select({ sq: power(x, val(2)) })
      .toSQL()
    expect(q.sql).toContain(`POWER([x], @p0)`)
  })

  it("composes with column references on both sides", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("measurements")
      .select({ r: power(x, y) })
      .toSQL()
    expect(q.sql).toContain(`POWER("x", "y")`)
  })
})

// ─── sqrt ────────────────────────────────────────────────────────────────

describe("sqrt(expr)", () => {
  it.each([
    ["pg", pgDialect(), `SQRT("x")`] as const,
    ["mysql", mysqlDialect(), "SQRT(`x`)"] as const,
    ["sqlite", sqliteDialect(), `SQRT("x")`] as const,
    ["mssql", mssqlDialect(), `SQRT([x])`] as const,
  ])("emits SQRT on %s", (_name, dialect, expected) => {
    const db = sumak({ dialect, schema })
    const q = db
      .selectFrom("measurements")
      .select({ r: sqrt(x) })
      .toSQL()
    expect(q.sql).toContain(expected)
  })
})

// ─── ln ──────────────────────────────────────────────────────────────────

describe("ln(expr)", () => {
  it("emits LN on PG", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("measurements")
      .select({ l: ln(x) })
      .toSQL()
    expect(q.sql).toContain(`LN("x")`)
  })

  it("emits LN on MySQL", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db
      .selectFrom("measurements")
      .select({ l: ln(x) })
      .toSQL()
    expect(q.sql).toContain("LN(`x`)")
  })

  it("emits LN on SQLite (3.35+)", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    const q = db
      .selectFrom("measurements")
      .select({ l: ln(x) })
      .toSQL()
    expect(q.sql).toContain(`LN("x")`)
  })

  it("rewrites LN(x) → LOG(x) on MSSQL (MSSQL's LOG is natural log)", () => {
    const db = sumak({ dialect: mssqlDialect(), schema })
    const q = db
      .selectFrom("measurements")
      .select({ l: ln(x) })
      .toSQL()
    expect(q.sql).toContain(`LOG([x])`)
    // Critically: we should NOT emit a bare LN, which MSSQL rejects.
    expect(q.sql).not.toMatch(/\bLN\(/)
  })
})

// ─── log (base-10, normalised) ──────────────────────────────────────────

describe("log(expr) — base-10 across every dialect", () => {
  it("emits LOG on PG (LOG is base-10 natively)", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("measurements")
      .select({ l: log(x) })
      .toSQL()
    expect(q.sql).toContain(`LOG("x")`)
  })

  it("rewrites LOG(x) → LOG10(x) on MySQL (MySQL's LOG is natural log)", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db
      .selectFrom("measurements")
      .select({ l: log(x) })
      .toSQL()
    expect(q.sql).toContain("LOG10(`x`)")
    // Bare LOG would be the natural log on MySQL — that's wrong for `log()`.
    expect(q.sql).not.toMatch(/\bLOG\(`x`\)/)
  })

  it("rewrites LOG(x) → LOG10(x) on MSSQL (MSSQL's LOG is natural log)", () => {
    const db = sumak({ dialect: mssqlDialect(), schema })
    const q = db
      .selectFrom("measurements")
      .select({ l: log(x) })
      .toSQL()
    expect(q.sql).toContain(`LOG10([x])`)
    expect(q.sql).not.toMatch(/\bLOG\([^1]/)
  })

  it("emits LOG on SQLite (3.35+ — LOG is base-10 natively)", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    const q = db
      .selectFrom("measurements")
      .select({ l: log(x) })
      .toSQL()
    expect(q.sql).toContain(`LOG("x")`)
  })
})

// ─── exp ─────────────────────────────────────────────────────────────────

describe("exp(expr)", () => {
  it.each([
    ["pg", pgDialect(), `EXP("x")`] as const,
    ["mysql", mysqlDialect(), "EXP(`x`)"] as const,
    ["sqlite", sqliteDialect(), `EXP("x")`] as const,
    ["mssql", mssqlDialect(), `EXP([x])`] as const,
  ])("emits EXP on %s", (_name, dialect, expected) => {
    const db = sumak({ dialect, schema })
    const q = db
      .selectFrom("measurements")
      .select({ r: exp(x) })
      .toSQL()
    expect(q.sql).toContain(expected)
  })
})

// ─── sign ────────────────────────────────────────────────────────────────

describe("sign(expr)", () => {
  it.each([
    ["pg", pgDialect(), `SIGN("x")`] as const,
    ["mysql", mysqlDialect(), "SIGN(`x`)"] as const,
    ["sqlite", sqliteDialect(), `SIGN("x")`] as const,
    ["mssql", mssqlDialect(), `SIGN([x])`] as const,
  ])("emits SIGN on %s", (_name, dialect, expected) => {
    const db = sumak({ dialect, schema })
    const q = db
      .selectFrom("measurements")
      .select({ r: sign(x) })
      .toSQL()
    expect(q.sql).toContain(expected)
  })
})

// ─── pi ──────────────────────────────────────────────────────────────────

describe("pi()", () => {
  it("emits PI() on PG", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db.selectFrom("measurements").select({ p: pi() }).toSQL()
    expect(q.sql).toContain(`PI()`)
  })

  it("emits PI() on MySQL", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db.selectFrom("measurements").select({ p: pi() }).toSQL()
    expect(q.sql).toContain(`PI()`)
  })

  it("emits PI() on MSSQL", () => {
    const db = sumak({ dialect: mssqlDialect(), schema })
    const q = db.selectFrom("measurements").select({ p: pi() }).toSQL()
    expect(q.sql).toContain(`PI()`)
  })

  it("emits PI() on SQLite (3.35+ math functions)", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    const q = db.selectFrom("measurements").select({ p: pi() }).toSQL()
    expect(q.sql).toContain("PI()")
  })
})

// ─── degrees / radians / sin / cos / tan ────────────────────────────────

describe("trigonometric and angle-conversion builders", () => {
  it.each([
    ["degrees", degrees, "DEGREES"] as const,
    ["radians", radians, "RADIANS"] as const,
    ["sin", sin, "SIN"] as const,
    ["cos", cos, "COS"] as const,
    ["tan", tan, "TAN"] as const,
  ])("emits %s on PG / MySQL / SQLite / MSSQL", (_name, fn, sqlName) => {
    for (const dialect of [pgDialect(), mysqlDialect(), sqliteDialect(), mssqlDialect()]) {
      const db = sumak({ dialect, schema })
      const q = db
        .selectFrom("measurements")
        .select({ r: fn(angle) })
        .toSQL()
      expect(q.sql).toContain(`${sqlName}(`)
    }
  })

  it("sin(radians(degrees)) composes — angle-degree conversion idiom", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("measurements")
      .select({ y: sin(radians(angle)) })
      .toSQL()
    expect(q.sql).toContain(`SIN(RADIANS("angle"))`)
  })
})

// ─── Composition with the rest of the surface ───────────────────────────

describe("math builders compose with other expressions", () => {
  const db = sumak({ dialect: pgDialect(), schema })

  it("nests sqrt(power(x, 2)) inside a select projection", () => {
    const q = db
      .selectFrom("measurements")
      .select({ d: sqrt(power(x, val(2))) })
      .toSQL()
    expect(q.sql).toContain(`SQRT(POWER("x", $1))`)
  })

  it("uppercases all of the math function names through STANDARD_FUNCTIONS", () => {
    const q = db
      .selectFrom("measurements")
      .select({ a: sqrt(x), b: exp(x), c: ln(x), d: log(x) })
      .toSQL()
    expect(q.sql).toMatch(/SQRT\(/)
    expect(q.sql).toMatch(/EXP\(/)
    expect(q.sql).toMatch(/LN\(/)
    expect(q.sql).toMatch(/LOG\(/)
  })
})

const selectOf = (expr: SelectNode["columns"][0]): SelectNode => ({
  ...createSelectNode(),
  columns: [expr],
  from: { type: "table_ref", name: "t" },
})

describe("GREATEST / LEAST rewrites on SQLite", () => {
  const greatest: FunctionCallNode = {
    type: "function_call",
    name: "GREATEST",
    args: [
      { type: "column_ref", column: "a" },
      { type: "column_ref", column: "b" },
    ],
  }
  const least: FunctionCallNode = {
    type: "function_call",
    name: "LEAST",
    args: [
      { type: "column_ref", column: "a" },
      { type: "column_ref", column: "b" },
    ],
  }

  it("SQLite GREATEST → MAX(a, b)", () => {
    const r = new SqlitePrinter().print(selectOf(greatest))
    expect(r.sql).toContain("MAX(")
    expect(r.sql).not.toContain("GREATEST")
  })

  it("SQLite LEAST → MIN(a, b)", () => {
    const r = new SqlitePrinter().print(selectOf(least))
    expect(r.sql).toContain("MIN(")
    expect(r.sql).not.toContain("LEAST")
  })

  it("PG GREATEST stays GREATEST (native)", () => {
    const r = new PgPrinter().print(selectOf(greatest))
    expect(r.sql).toContain("GREATEST(")
  })

  it("SQLite GREATEST with 1 arg throws (would collapse to aggregate)", () => {
    const oneArg: FunctionCallNode = {
      type: "function_call",
      name: "GREATEST",
      args: [{ type: "column_ref", column: "a" }],
    }
    expect(() => new SqlitePrinter().print(selectOf(oneArg))).toThrow(
      UnsupportedDialectFeatureError,
    )
  })
})
