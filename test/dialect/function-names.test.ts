import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { FN_CASES, FN_TABLES, compileCase } from "../helpers/function-cases.ts"
import { FN_EXPECTED } from "../helpers/function-expected.ts"

const dbs = {
  pg: sumak({ dialect: pgDialect({ version: 17 }), schema: defineSchema({ tables: FN_TABLES }) }),
  mysql: sumak({ dialect: mysqlDialect(), schema: defineSchema({ tables: FN_TABLES }) }),
  sqlite: sumak({ dialect: sqliteDialect(), schema: defineSchema({ tables: FN_TABLES }) }),
  mssql: sumak({
    dialect: mssqlDialect({ version: 2022 }),
    schema: defineSchema({ tables: FN_TABLES }),
  }),
}

describe("function names and forms per dialect", () => {
  it("has an expectation for every case", () => {
    expect(Object.keys(FN_EXPECTED).sort()).toEqual(FN_CASES.map((c) => c.id).sort())
  })

  for (const dialect of ["pg", "mysql", "sqlite", "mssql"] as const) {
    describe(dialect, () => {
      it.each(FN_CASES.map((c) => [c.id, c] as const))("%s", (id, c) => {
        const expected = FN_EXPECTED[id]![dialect]
        if ("unsupported" in expected) {
          expect(() => compileCase(dbs[dialect], c)).toThrow(UnsupportedDialectFeatureError)
          expect(() => compileCase(dbs[dialect], c)).toThrow(expected.unsupported)
          return
        }
        const compiled = compileCase(dbs[dialect], c)
        expect(compiled.sql).toBe(expected.sql)
        expect(compiled.params).toEqual(expected.params)
      })
    })
  }
})
