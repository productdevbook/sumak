import { describe, expect, expectTypeOf, it } from "vitest"

import { FEATURES } from "../../src/dialect/features.ts"
import type { FeatureName, Supports } from "../../src/dialect/features.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import { serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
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
  const schema = defineSchema({ tables: { users: { id: serial() } } })

  it("carries the dialect as the second parameter", () => {
    expectTypeOf(sumak({ dialect: pgDialect(), schema })).toExtend<Sumak<typeof schema, "pg">>()
    const my = sumak({ dialect: mysqlDialect(), schema })
    expectTypeOf(my).toExtend<Sumak<typeof schema, "mysql">>()
    expectTypeOf(my).not.toExtend<Sumak<typeof schema, "pg">>()
  })

  it("an annotation without the second parameter still accepts every dialect", () => {
    const wide: Sumak<typeof schema> = sumak({ dialect: sqliteDialect(), schema })
    expect(wide.dialectName()).toBe("sqlite")
  })
})

describe("Supports<D, F>", () => {
  it("resolves to a boolean literal from FEATURES", () => {
    expectTypeOf<Supports<"pg", "DISTINCT_ON">>().toEqualTypeOf<true>()
    expectTypeOf<Supports<"mysql", "DISTINCT_ON">>().toEqualTypeOf<true>()
    expectTypeOf<Supports<"mysql", "BETWEEN_SYMMETRIC">>().toEqualTypeOf<false>()
    expectTypeOf<Supports<"sqlite", "RETURNING">>().toEqualTypeOf<true>()
    expectTypeOf<Supports<"mssql", "RETURNING">>().toEqualTypeOf<false>()
  })

  it("FeatureName is the key set of FEATURES", () => {
    expectTypeOf<FeatureName>().toEqualTypeOf<keyof typeof FEATURES>()
    expectTypeOf<"RETURNING">().toExtend<FeatureName>()
  })

  it("FEATURES keeps literal dialect lists", () => {
    expectTypeOf(FEATURES.BETWEEN_SYMMETRIC.dialects).toEqualTypeOf<readonly ["pg"]>()
  })
})
