import { describe, expect, it } from "vitest"

import { FEATURES, supportsFeature } from "../../src/dialect/features.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { FUNCTION_FEATURES } from "../../src/printer/function-tables.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"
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

  describe("each version of a dialect agrees with its own feature answers", () => {
    const versions = {
      "pg 15": pgDialect(),
      "pg 16": pgDialect({ version: 16 }),
      "pg 17": pgDialect({ version: 17 }),
      "mysql 8.4": mysqlDialect(),
      "mariadb 10.11": mysqlDialect({ flavor: "mariadb" }),
      "mariadb 13.1": mysqlDialect({ flavor: "mariadb", version: "13.1" }),
      "sqlite 3.45": sqliteDialect(),
      "mssql 2019": mssqlDialect(),
      "mssql 2022": mssqlDialect({ version: 2022 }),
    }
    for (const c of FN_CASES.filter((x) => x.feature !== undefined)) {
      it.each(Object.entries(versions))(`${c.id} on %s`, (_label, dialect) => {
        const db = sumak({
          dialect: dialect as Dialect<SQLDialect>,
          schema: defineSchema({ tables: FN_TABLES }),
        })
        if (supportsFeature(dialect, c.feature!)) {
          expect(() => compileCase(db as never, c)).not.toThrow()
        } else {
          expect(() => compileCase(db as never, c)).toThrow(UnsupportedDialectFeatureError)
        }
      })
    }
  })
})
