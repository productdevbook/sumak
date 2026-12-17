import { describe, expect, expectTypeOf, it } from "vitest"

import { FEATURES } from "../../src/dialect/features.ts"
import * as mssql from "../../src/query/functions-mssql.ts"
import * as mysql from "../../src/query/functions-mysql.ts"
import * as pg from "../../src/query/functions-pg.ts"
import * as portable from "../../src/query/functions-portable.ts"
import * as sqlite from "../../src/query/functions-sqlite.ts"
import * as all from "../../src/query/functions.ts"
import type { SQLDialect } from "../../src/types.ts"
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

  it("a function a dialect lacks does not compile there", () => {
    expectTypeOf(pg.stddev).toBeFunction()
    expectTypeOf(mysql.stddev).toBeFunction()
    expectTypeOf(sqlite.stddev).toBeFunction()
    // @ts-expect-error SQL Server has no STDDEV
    void mssql.stddev
    // @ts-expect-error array functions are PostgreSQL only
    void mysql.arrayAppend
    // @ts-expect-error regression aggregates are PostgreSQL only
    void sqlite.corr
    // @ts-expect-error DATE_TRUNC is PostgreSQL only
    void portable.dateTrunc
    // @ts-expect-error SQLite has no OVERLAY
    void sqlite.overlay
    expectTypeOf(mssql.overlay).toBeFunction()
  })
})
