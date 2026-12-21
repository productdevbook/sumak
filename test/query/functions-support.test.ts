import { describe, expect, expectTypeOf, it } from "vitest"

import { FEATURES } from "../../src/dialect/features.ts"
import * as mssql from "../../src/query/functions-mssql.ts"
import * as mysql from "../../src/query/functions-mysql.ts"
import * as pg from "../../src/query/functions-pg.ts"
import * as portable from "../../src/query/functions-portable.ts"
import * as sqlite from "../../src/query/functions-sqlite.ts"
import * as all from "../../src/query/functions.ts"
import * as f from "../../src/query/functions.ts"
import type { SQLDialect } from "../../src/types.ts"
import { CALLS, compiles } from "./functions-calls.ts"
import { roots } from "./functions-fixture.ts"
import { SUPPORT } from "./functions-support.ts"

const barrels = { pg, mysql, sqlite, mssql } as const
const dialectNames = Object.keys(barrels) as SQLDialect[]

function supports(name: string, dialect: SQLDialect): boolean {
  if (name === "case_" || name === "caseOn") return true
  const needs = SUPPORT[name as keyof typeof SUPPORT]
  if (needs === "all") return true
  if ("only" in needs) return needs.only.includes(dialect)
  return needs.features.every((feature) =>
    (FEATURES[feature].dialects as readonly SQLDialect[]).includes(dialect),
  )
}

const functionNames = Object.keys(all).filter((name) => /^[a-z]/.test(name))

describe("functions per dialect", () => {
  it("every function has a support entry", () => {
    expect(functionNames.toSorted()).toEqual(
      ["case_", "caseOn", ...Object.keys(SUPPORT)].toSorted(),
    )
  })

  for (const dialect of dialectNames) {
    it(`${dialect} exports exactly what the feature matrix lets it run`, () => {
      const expected = functionNames.filter((name) => supports(name, dialect))
      expect(Object.keys(barrels[dialect]).toSorted()).toEqual(expected.toSorted())
    })
  }

  it("the portable set is what all four dialects run", () => {
    const expected = functionNames.filter((name) => dialectNames.every((d) => supports(name, d)))
    expect(Object.keys(portable).toSorted()).toEqual(expected.toSorted())
  })

  it("a function that exists in some dialect is exported by that dialect's entry", () => {
    for (const name of functionNames) {
      expect(
        dialectNames.some((d) => name in barrels[d]),
        name,
      ).toBe(true)
    }
  })

  describe("the support table agrees with the printers", () => {
    const ungated = ["mergeAction", "mergeActionMssql"]
    const names = (Object.keys(CALLS) as (keyof typeof CALLS)[]).filter((n) => !ungated.includes(n))

    for (const dialect of dialectNames) {
      it(`${dialect}: a function compiles exactly when the table says it runs`, () => {
        const compiled = names.filter((name) => compiles(name, dialect))
        expect(compiled.toSorted()).toEqual(names.filter((n) => supports(n, dialect)).toSorted())
      })
    }

    it("covers every function but the CASE builders", () => {
      expect(Object.keys(CALLS).toSorted()).toEqual(Object.keys(SUPPORT).toSorted())
    })

    it("ltrim and rtrim take a character set only where TRIM_CHARS_ARG says", () => {
      for (const dialect of dialectNames) {
        const allowed = (FEATURES.TRIM_CHARS_ARG.dialects as readonly SQLDialect[]).includes(
          dialect,
        )
        for (const fn of [f.ltrim, f.rtrim]) {
          const build = () =>
            roots[dialect]
              .selectFrom("events")
              .select(({ events: e }) => ({ x: fn(e.name, "ab") }))
              .toSQL()
          if (allowed) expect(build, dialect).not.toThrow()
          else expect(build, dialect).toThrow(/not supported/)
        }
      }
    })
  })

  it("a function a dialect lacks does not compile there", () => {
    expectTypeOf(pg.stddev).toBeFunction()
    expectTypeOf(mysql.stddev).toBeFunction()
    expectTypeOf(mssql.stddev).toBeFunction()
    // @ts-expect-error SQLite has no statistical aggregates
    void sqlite.stddev
    // @ts-expect-error array functions are PostgreSQL only
    void mysql.arrayAppend
    // @ts-expect-error regression aggregates are PostgreSQL only
    void sqlite.corr
    // @ts-expect-error DATE_TRUNC is PostgreSQL and SQL Server only
    void portable.dateTrunc
    expectTypeOf(mssql.dateTrunc).toBeFunction()
    // @ts-expect-error only PostgreSQL has OVERLAY
    void mssql.overlay
    // @ts-expect-error SQLite has no REVERSE
    void sqlite.reverse
    // @ts-expect-error SQL Server has no aggregate that builds a JSON array
    void mssql.jsonAgg
    // @ts-expect-error SQLite has no LPAD
    void sqlite.lpad
    // @ts-expect-error SQL Server 2022 has no RPAD
    void mssql.rpad
    // @ts-expect-error SQLite has no REPEAT
    void sqlite.repeat
    // @ts-expect-error RAND() is one value per query on SQL Server
    void mssql.random
    // @ts-expect-error SQLite has no containment test
    void sqlite.jsonContains
    // @ts-expect-error SQL Server has no containment test
    void mssql.jsonContains
    // @ts-expect-error the jsonb operators are PostgreSQL only
    void mysql.jsonHasKey
    // @ts-expect-error jsonb_set is PostgreSQL only
    void sqlite.jsonSet
    // @ts-expect-error pgvector is a PostgreSQL extension
    void mysql.l2Distance
    // @ts-expect-error pgvector is a PostgreSQL extension
    void sqlite.cosineDistance
    // @ts-expect-error pgvector is a PostgreSQL extension
    void mssql.negativeInnerProduct
    // @ts-expect-error pgvector is a PostgreSQL extension
    void portable.l1Distance
    // @ts-expect-error MySQL has no ranking function
    void mysql.textRank
    // @ts-expect-error SQL Server has no highlighting function
    void mssql.highlight
  })
})
