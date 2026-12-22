import { describe, expect, it } from "vitest"

import * as defs from "../../src/dialect/feature-defs.ts"
import { featureNames } from "../../src/dialect/feature-names.ts"
import {
  assertFeature,
  dialectsForFeature,
  FEATURES,
  supportsFeature,
} from "../../src/dialect/features.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import {
  MARIADB_REFUSED,
  MSSQL_REFUSED,
  MYSQL_REFUSED,
  PG_REFUSED,
  SQLITE_REFUSED,
} from "../../src/dialect/refused.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { MINIMUM_VERSIONS } from "../../src/dialect/version.ts"
import { InvalidArgumentError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import type { SQLDialect } from "../../src/types.ts"

const ALL_DIALECTS: SQLDialect[] = ["pg", "mysql", "sqlite", "mssql"]

describe("dialect feature matrix", () => {
  it("every feature declares at least one supporting dialect", () => {
    for (const [key, def] of Object.entries(FEATURES)) {
      expect(def.dialects.length, `feature ${key} has no dialects`).toBeGreaterThan(0)
    }
  })

  it("every feature uses only known dialect identifiers", () => {
    for (const [key, def] of Object.entries(FEATURES)) {
      for (const d of def.dialects) {
        expect(ALL_DIALECTS, `feature ${key} uses unknown dialect "${d}"`).toContain(d)
      }
    }
  })

  it("every feature has a non-empty user-facing label", () => {
    for (const [key, def] of Object.entries(FEATURES)) {
      expect(def.label.trim().length, `feature ${key} has empty label`).toBeGreaterThan(0)
    }
  })

  it("ALTER_TABLE_CONSTRAINTS names the SQLite version that added it", () => {
    expect(FEATURES.ALTER_TABLE_CONSTRAINTS.since.sqlite).toBe("3.53.0")
    expect(FEATURES.ALTER_TABLE_CONSTRAINTS.dialects).toContain("sqlite")
  })

  it("every feature has a hint that is one sentence", () => {
    for (const [key, def] of Object.entries(FEATURES)) {
      expect(def.hint.trim().length, `feature ${key} has no hint`).toBeGreaterThan(0)
      expect(def.hint.endsWith("."), `hint of ${key} ends with a full stop`).toBe(true)
    }
  })

  it("dialects lists exactly the dialect names that have an engine key in since", () => {
    for (const [key, def] of Object.entries(FEATURES)) {
      const since = def.since as Partial<Record<string, string>>
      const named = ALL_DIALECTS.filter((d) => since[d] !== undefined)
      expect([...def.dialects].sort(), `feature ${key}`).toEqual(named.sort())
    }
  })

  it("every since value is a version of its engine and every key an engine", () => {
    const engines = ["pg", "mysql", "mariadb", "sqlite", "mssql"]
    for (const [key, def] of Object.entries(FEATURES)) {
      for (const [engine, since] of Object.entries(def.since)) {
        expect(engines, `feature ${key}`).toContain(engine)
        expect(since, `feature ${key} on ${engine}`).toMatch(/^\d+(\.\d+){0,2}$/)
      }
    }
  })

  it("feature keys are unique (enforced by TS Record but assert)", () => {
    const keys = Object.keys(FEATURES)
    expect(new Set(keys).size).toBe(keys.length)
  })

  describe("supportsFeature", () => {
    it("agrees with the matrix entry", () => {
      expect(supportsFeature("pg", "BETWEEN_SYMMETRIC")).toBe(true)
      expect(supportsFeature("mysql", "BETWEEN_SYMMETRIC")).toBe(false)
      expect(supportsFeature("sqlite", "BETWEEN_SYMMETRIC")).toBe(false)
      expect(supportsFeature("mssql", "BETWEEN_SYMMETRIC")).toBe(false)

      for (const dialect of ALL_DIALECTS) {
        expect(supportsFeature(dialect, "DISTINCT_ON")).toBe(true)
      }
      expect(supportsFeature("mssql", "LATERAL_JOIN")).toBe(true)
      expect(supportsFeature("sqlite", "LATERAL_JOIN")).toBe(false)
      for (const feature of ["FOR_UPDATE", "FOR_UPDATE_OF", "SKIP_LOCKED", "NOWAIT"] as const) {
        expect(supportsFeature("mssql", feature)).toBe(true)
      }
      expect(supportsFeature("mssql", "FOR_NO_KEY_UPDATE")).toBe(false)

      expect(supportsFeature("mysql", "ON_DUPLICATE_KEY_UPDATE")).toBe(true)
      expect(supportsFeature("pg", "ON_DUPLICATE_KEY_UPDATE")).toBe(false)

      expect(supportsFeature("pg", "WINDOW_FUNCTIONS")).toBe(true)
      expect(supportsFeature("mysql", "WINDOW_FUNCTIONS")).toBe(true)
      expect(supportsFeature("sqlite", "WINDOW_FUNCTIONS")).toBe(true)
      expect(supportsFeature("mssql", "WINDOW_FUNCTIONS")).toBe(true)
    })
  })

  describe("assertFeature", () => {
    it("no-ops when supported", () => {
      expect(() => assertFeature("pg", "RETURNING")).not.toThrow()
    })

    it("names the hint and the engines that have the feature", () => {
      expect.assertions(5)
      try {
        assertFeature("mysql", "FULL_OUTER_JOIN")
      } catch (err) {
        const e = err as UnsupportedDialectFeatureError
        expect(e.message).toBe(
          "FULL OUTER JOIN is not supported in mysql 8.4. Use a UNION of a LEFT JOIN and a RIGHT JOIN. Run on pg, sqlite or mssql.",
        )
        expect(e.dialect).toBe("mysql")
        expect(e.feature).toBe("FULL OUTER JOIN")
        expect(e.alternatives).toEqual(["pg", "sqlite", "mssql"])
        expect(e.since).toBeUndefined()
      }
    })

    it("says which version has a feature that is only too new", () => {
      expect.assertions(4)
      try {
        assertFeature(pgDialect(), "MERGE_RETURNING")
      } catch (err) {
        const e = err as UnsupportedDialectFeatureError
        expect(e.message).toContain("needs PostgreSQL 17 or later; this dialect is 15.")
        expect(e.since).toBe("17")
        expect(e.dialect).toBe("pg")
        expect(e.alternatives).toEqual(["mssql"])
      }
    })

    it("throws UnsupportedDialectFeatureError with feature label in message", () => {
      expect(() => assertFeature("mysql", "RETURNING")).toThrow(UnsupportedDialectFeatureError)
      try {
        assertFeature("mysql", "RETURNING")
      } catch (err) {
        expect((err as Error).message).toContain("RETURNING")
        expect((err as Error).message).toContain("mysql")
      }
    })
  })

  describe("supportsFeature reads the dialect value", () => {
    it("a name means the oldest supported version", () => {
      expect(supportsFeature("pg", "MERGE_RETURNING")).toBe(false)
      expect(supportsFeature("pg", "ANY_VALUE_FN")).toBe(false)
      expect(supportsFeature("sqlite", "ALTER_TABLE_CONSTRAINTS")).toBe(false)
    })

    it("a dialect value reads its version", () => {
      expect(supportsFeature(pgDialect({ version: 17 }), "MERGE_RETURNING")).toBe(true)
      expect(supportsFeature(pgDialect({ version: 16 }), "MERGE_RETURNING")).toBe(false)
      expect(supportsFeature(pgDialect({ version: 16 }), "ANY_VALUE_FN")).toBe(true)
      expect(supportsFeature(mssqlDialect({ version: 2022 }), "DATE_TRUNC_FN")).toBe(true)
      expect(supportsFeature(mssqlDialect(), "DATE_TRUNC_FN")).toBe(false)
      expect(supportsFeature(mssqlDialect({ version: 2022 }), "GREATEST_LEAST_FNS")).toBe(true)
      expect(supportsFeature(mssqlDialect(), "GREATEST_LEAST_FNS")).toBe(false)
      expect(supportsFeature(sqliteDialect({ version: "3.53" }), "ALTER_TABLE_CONSTRAINTS")).toBe(
        true,
      )
    })

    it("a dialect value reads its flavor", () => {
      const mariadb = mysqlDialect({ flavor: "mariadb" })
      expect(supportsFeature(mysqlDialect(), "RETURNING")).toBe(false)
      expect(supportsFeature(mariadb, "RETURNING")).toBe(true)
      expect(supportsFeature(mariadb, "RETURNING_DELETE")).toBe(true)
      expect(supportsFeature(mariadb, "RETURNING_UPDATE")).toBe(false)
      expect(
        supportsFeature(mysqlDialect({ flavor: "mariadb", version: "13.0" }), "RETURNING_UPDATE"),
      ).toBe(true)
      expect(supportsFeature(mariadb, "LATERAL_JOIN")).toBe(false)
      expect(supportsFeature(mysqlDialect(), "LATERAL_JOIN")).toBe(true)
      expect(supportsFeature(mariadb, "JSON_QUERY_FN")).toBe(true)
      expect(supportsFeature(mysqlDialect(), "JSON_QUERY_FN")).toBe(false)
      expect(supportsFeature(mariadb, "JSON_ARROW")).toBe(false)
      expect(
        supportsFeature(mysqlDialect({ flavor: "mariadb", version: "13.1" }), "JSON_ARROW"),
      ).toBe(true)
      expect(supportsFeature(mariadb, "ANY_VALUE_FN")).toBe(false)
      expect(supportsFeature(mariadb, "CAST_AS_JSON")).toBe(false)
    })

    it("Dialect.supports is the same answer", () => {
      const pg17 = pgDialect({ version: 17 })
      for (const name of Object.keys(FEATURES) as (keyof typeof FEATURES)[]) {
        expect(pg17.supports(name)).toBe(supportsFeature(pg17, name))
      }
    })
  })

  describe("the refused features of each engine", () => {
    it.each([
      ["pg", PG_REFUSED],
      ["mysql", MYSQL_REFUSED],
      ["mariadb", MARIADB_REFUSED],
      ["sqlite", SQLITE_REFUSED],
      ["mssql", MSSQL_REFUSED],
    ] as const)("%s: what its oldest supported release lacks", (engine, refused) => {
      const oldest = {
        name: engine === "mariadb" ? "mysql" : engine,
        engine,
        version: MINIMUM_VERSIONS[engine],
      } as const
      const lacking = (Object.keys(FEATURES) as (keyof typeof FEATURES)[]).filter(
        (name) => !supportsFeature(oldest, name),
      )
      expect(Object.keys(refused).sort()).toEqual([...lacking].sort())
      for (const name of lacking) expect(refused[name]).toBe(FEATURES[name])
    })

    it("FEATURES names every definition by its own name", () => {
      expect(FEATURES).toEqual({ ...defs })
    })

    it("featureNames() holds the names of FEATURES", () => {
      expect([...featureNames()]).toEqual(Object.keys(FEATURES))
    })

    it.each([
      pgDialect(),
      mysqlDialect(),
      mysqlDialect({ flavor: "mariadb" }),
      sqliteDialect(),
      mssqlDialect(),
    ])("Dialect.supports refuses a name that is no feature ($engine)", (dialect) => {
      for (const name of ["typo", "returning", "", "toString", "__proto__", undefined]) {
        expect(() => dialect.supports(name as never), String(name)).toThrow(InvalidArgumentError)
      }
      expect(() => dialect.supports("typo" as never)).toThrow(
        'dialect.supports() takes the name of a feature in FEATURES, got "typo".',
      )
    })

    it("Dialect.supports follows the version for every engine", () => {
      for (const dialect of [
        mysqlDialect(),
        mysqlDialect({ flavor: "mariadb" }),
        mysqlDialect({ flavor: "mariadb", version: "13.1" }),
        sqliteDialect(),
        sqliteDialect({ version: "3.53" }),
        mssqlDialect(),
        mssqlDialect({ version: 2022 }),
      ]) {
        for (const name of Object.keys(FEATURES) as (keyof typeof FEATURES)[]) {
          expect(dialect.supports(name), name).toBe(supportsFeature(dialect, name))
        }
      }
    })
  })

  describe("dialectsForFeature", () => {
    it("returns the configured list", () => {
      expect([...dialectsForFeature("BETWEEN_SYMMETRIC")]).toEqual(["pg"])
      const onConflict = [...dialectsForFeature("ON_CONFLICT")].sort()
      expect(onConflict).toEqual(["mssql", "pg", "sqlite"])
    })
  })

  describe("cross-feature sanity", () => {
    it("RETURNING_UPDATE ⊆ RETURNING (UPDATE variant never supported alone)", () => {
      const ret = new Set(dialectsForFeature("RETURNING"))
      for (const d of dialectsForFeature("RETURNING_UPDATE")) {
        expect(ret.has(d), `${d} supports RETURNING_UPDATE but not RETURNING`).toBe(true)
      }
    })

    it("FOR_UPDATE_OF ⊆ FOR_UPDATE", () => {
      const base = new Set(dialectsForFeature("FOR_UPDATE"))
      for (const d of dialectsForFeature("FOR_UPDATE_OF")) {
        expect(base.has(d), `${d} supports FOR_UPDATE_OF but not FOR_UPDATE`).toBe(true)
      }
    })

    it("SKIP_LOCKED + NOWAIT ⊆ FOR_UPDATE", () => {
      const base = new Set(dialectsForFeature("FOR_UPDATE"))
      for (const d of dialectsForFeature("SKIP_LOCKED")) {
        expect(base.has(d)).toBe(true)
      }
      for (const d of dialectsForFeature("NOWAIT")) {
        expect(base.has(d)).toBe(true)
      }
    })
  })
})
