import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { versionAtLeast } from "../../src/dialect/version.ts"
import { InvalidConfigError } from "../../src/errors.ts"

describe("dialect versions", () => {
  it("no option means the oldest supported version", () => {
    expect(pgDialect().version).toMatchObject({ raw: "15", major: 15, minor: 0 })
    expect(mysqlDialect().version).toMatchObject({ raw: "8.4", major: 8, minor: 4 })
    expect(mysqlDialect({ flavor: "mariadb" }).version).toMatchObject({ major: 10, minor: 11 })
    expect(sqliteDialect().version).toMatchObject({ raw: "3.45", major: 3, minor: 45 })
    expect(mssqlDialect().version).toMatchObject({ raw: "2019", major: 2019 })
    for (const d of [pgDialect(), mysqlDialect(), sqliteDialect(), mssqlDialect()]) {
      expect(d.versionGiven).toBe(false)
    }
  })

  it("reads the spellings of a version", () => {
    expect(pgDialect({ version: 17 }).version).toMatchObject({ major: 17, minor: 0 })
    expect(pgDialect({ version: "17" }).version.major).toBe(17)
    expect(pgDialect({ version: "17.2" }).version).toMatchObject({ major: 17, minor: 2 })
    expect(mysqlDialect({ version: "8.4.3" }).version).toMatchObject({ major: 8, minor: 4 })
    expect(mysqlDialect({ flavor: "mariadb", version: "11.4.2" }).version).toMatchObject({
      major: 11,
      minor: 4,
    })
    expect(sqliteDialect({ version: "3.45.1" }).version).toMatchObject({ major: 3, minor: 45 })
    expect(mssqlDialect({ version: 2022 }).version.major).toBe(2022)
    expect(mssqlDialect({ version: "2022" }).version.major).toBe(2022)
    expect(mssqlDialect({ version: "16.0.4135.4" }).version.major).toBe(2022)
    expect(mssqlDialect({ version: "15.0.2000.5" }).version.major).toBe(2019)
    expect(mssqlDialect({ version: "17.0.1000.7" }).version.major).toBe(2025)
    expect(pgDialect({ version: 17 }).versionGiven).toBe(true)
  })

  it("a version above the newest known is accepted", () => {
    expect(pgDialect({ version: 99 }).supports("MERGE_RETURNING")).toBe(true)
    expect(mysqlDialect({ flavor: "mariadb", version: "99.0" }).supports("JSON_ARROW")).toBe(true)
  })

  it("a version below the minimum throws InvalidConfigError naming the option", () => {
    const cases: [() => unknown, RegExp][] = [
      [() => pgDialect({ version: 14 }), /PostgreSQL version 14 is below.*oldest supported is 15/],
      [() => mysqlDialect({ version: "8.0" }), /MySQL version "8.0" is below/],
      [
        () => mysqlDialect({ flavor: "mariadb", version: "10.10" }),
        /MariaDB version "10.10" is below.*is 10.11/,
      ],
      [() => sqliteDialect({ version: "3.44" }), /SQLite version "3.44" is below/],
      [() => mssqlDialect({ version: 2017 }), /SQL Server version 2017 is below/],
      [() => mssqlDialect({ version: "14.0.1000.1" }), /SQL Server version "14.0.1000.1" is below/],
    ]
    for (const [make, message] of cases) {
      let thrown: unknown
      try {
        make()
      } catch (err) {
        thrown = err
      }
      expect(thrown).toBeInstanceOf(InvalidConfigError)
      expect((thrown as InvalidConfigError).message).toMatch(message)
      expect((thrown as InvalidConfigError).option).toBe("dialect.version")
    }
  })

  it("a version that does not parse, or has the wrong type, throws", () => {
    const make = (f: () => unknown): void => {
      expect(f).toThrow(InvalidConfigError)
    }
    make(() => pgDialect({ version: "abc" }))
    make(() => pgDialect({ version: true as never }))
    make(() => mysqlDialect({ version: 8.4 as never }))
    make(() => mysqlDialect({ version: "8" }))
    make(() => sqliteDialect({ version: 3.45 as never }))
    make(() => mssqlDialect({ version: "SQL 2022" }))
    make(() => mssqlDialect({ version: "99.0.1" }))
  })

  it("flavor is accepted on mysqlDialect only and must be known", () => {
    expect(mysqlDialect().flavor).toBe("mysql")
    expect(mysqlDialect({ flavor: "mysql" }).engine).toBe("mysql")
    expect(mysqlDialect({ flavor: "mariadb" })).toMatchObject({ name: "mysql", flavor: "mariadb" })
    expect(mysqlDialect({ flavor: "mariadb" }).engine).toBe("mariadb")
    expect(pgDialect().flavor).toBeUndefined()
    expect(pgDialect().engine).toBe("pg")
    let thrown: unknown
    try {
      mysqlDialect({ flavor: "percona" as never })
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeInstanceOf(InvalidConfigError)
    expect((thrown as InvalidConfigError).option).toBe("dialect.flavor")
    expect(() => (pgDialect as (o: unknown) => unknown)({ flavor: "mariadb" })).toThrow(
      /no option "flavor"/,
    )
    expect(() => (sqliteDialect as (o: unknown) => unknown)({ flavour: 1 })).toThrow(
      InvalidConfigError,
    )
  })

  it("versionAtLeast() compares major and minor, the first time and the next", () => {
    const { version } = sqliteDialect({ version: "3.46.1" })
    for (let i = 0; i < 2; i++) {
      expect(versionAtLeast(version, "3.46")).toBe(true)
      expect(versionAtLeast(version, "3.9")).toBe(true)
      expect(versionAtLeast(version, "3.53.0")).toBe(false)
      expect(versionAtLeast(version, "4")).toBe(false)
    }
  })

  it("the dialect value is frozen", () => {
    expect(Object.isFrozen(pgDialect())).toBe(true)
    expect(Object.isFrozen(pgDialect().version)).toBe(true)
  })
})
