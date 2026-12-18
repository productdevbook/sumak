import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"

describe("transactionalDdl", () => {
  it.each([
    ["pg", pgDialect(), true],
    ["sqlite", sqliteDialect(), true],
    ["mssql", mssqlDialect(), true],
    ["mysql", mysqlDialect(), false],
  ])("%s", (_name, dialect, expected) => {
    expect(dialect.transactionalDdl).toBe(expected)
  })
})
