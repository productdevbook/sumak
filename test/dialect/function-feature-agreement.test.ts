import { describe, expect, it } from "vitest"

import { FEATURES, supportsFeature } from "../../src/dialect/features.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { FUNCTION_FEATURES } from "../../src/printer/function-tables.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { FN_CASES, FN_TABLES, compileCase } from "../helpers/function-cases.ts"

const dialects = {
  pg: pgDialect(),
  mysql: mysqlDialect(),
  sqlite: sqliteDialect(),
  mssql: mssqlDialect(),
}

describe("features.ts and the printers agree", () => {
  it("every function gate names a feature that exists", () => {
    for (const feature of Object.values(FUNCTION_FEATURES)) {
      expect(Object.keys(FEATURES)).toContain(feature)
    }
  })

  it("every function gate is exercised by at least one case", () => {
    const covered = new Set(FN_CASES.map((c) => c.feature))
    for (const feature of new Set(Object.values(FUNCTION_FEATURES))) {
      expect(covered, feature).toContain(feature)
    }
  })

  for (const c of FN_CASES.filter((x) => x.feature !== undefined)) {
    describe(c.id, () => {
      it.each(Object.keys(dialects) as (keyof typeof dialects)[])("%s", (dialect) => {
        const db = sumak({
          dialect: dialects[dialect],
          schema: defineSchema({ tables: FN_TABLES }),
        })
        const supported = supportsFeature(dialect, c.feature!)
        if (supported) expect(() => compileCase(db, c)).not.toThrow()
        else expect(() => compileCase(db, c)).toThrow(UnsupportedDialectFeatureError)
      })
    })
  }
})
