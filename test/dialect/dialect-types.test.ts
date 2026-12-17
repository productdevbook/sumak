import { describe, expect, expectTypeOf, it } from "vitest"

import {
  mssqlDialect,
  mysqlDialect,
  pgDialect,
  sqliteDialect,
  sumak,
  FEATURES,
  serial,
} from "../../src/index.ts"
import type { Dialect, FeatureName, Supports } from "../../src/index.ts"
import type { Sumak } from "../../src/sumak.ts"

describe("Dialect<D>", () => {
  it("each factory names its dialect in the type", () => {
    expectTypeOf(pgDialect()).toEqualTypeOf<Dialect<"pg">>()
    expectTypeOf(mysqlDialect()).toEqualTypeOf<Dialect<"mysql">>()
    expectTypeOf(sqliteDialect()).toEqualTypeOf<Dialect<"sqlite">>()
    expectTypeOf(mssqlDialect()).toEqualTypeOf<Dialect<"mssql">>()
    expect(pgDialect().name).toBe("pg")
  })

  it("a specific dialect is assignable to the wide Dialect", () => {
    expectTypeOf(pgDialect()).toExtend<Dialect>()
  })
})

describe("sumak() dialect inference", () => {
  const tables = { users: { id: serial() } }

  it("carries the dialect as the second parameter", () => {
    expectTypeOf(sumak({ dialect: pgDialect(), tables })).toExtend<
      Sumak<{ users: { id: number } }, "pg">
    >()
    const my = sumak({ dialect: mysqlDialect(), tables })
    expectTypeOf(my).toExtend<Sumak<any, "mysql">>()
    expectTypeOf(my).not.toExtend<Sumak<any, "pg">>()
  })

  it("an annotation without the second parameter still accepts every dialect", () => {
    const wide: Sumak<{ users: { id: number } }> = sumak({ dialect: sqliteDialect(), tables })
    expect(wide.dialectName()).toBe("sqlite")
  })
})

describe("Supports<D, F>", () => {
  it("resolves to a boolean literal from FEATURES", () => {
    expectTypeOf<Supports<"pg", "DISTINCT_ON">>().toEqualTypeOf<true>()
    expectTypeOf<Supports<"mysql", "DISTINCT_ON">>().toEqualTypeOf<false>()
    expectTypeOf<Supports<"sqlite", "RETURNING">>().toEqualTypeOf<true>()
    expectTypeOf<Supports<"mssql", "RETURNING">>().toEqualTypeOf<false>()
  })

  it("FeatureName is the key set of FEATURES", () => {
    expectTypeOf<FeatureName>().toEqualTypeOf<keyof typeof FEATURES>()
    expectTypeOf<"RETURNING">().toExtend<FeatureName>()
  })

  it("FEATURES keeps literal dialect lists", () => {
    expectTypeOf(FEATURES.DISTINCT_ON.dialects).toEqualTypeOf<readonly ["pg"]>()
  })
})
