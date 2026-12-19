import { describe, expect, expectTypeOf, it } from "vitest"

import { FEATURES } from "../../src/dialect/features.ts"
import type { Supports, TypedSince } from "../../src/dialect/features.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import { dialects, makeWrite } from "../query/write-fixture.ts"

type DialectOf<T> = T extends Dialect<infer D> ? D : never

const mariadb = mysqlDialect({ flavor: "mariadb" })
const mariadb13 = mysqlDialect({ flavor: "mariadb", version: "13.0.2" })
const pg15 = pgDialect()
const pg16 = pgDialect({ version: 16 })
const pg17 = pgDialect({ version: "17.2" })

function typeOnly(_check: () => void): void {}

describe("a literal version narrows Supports", () => {
  it("pg: MERGE ... RETURNING from 17", () => {
    expectTypeOf<Supports<DialectOf<typeof pg15>, "MERGE_RETURNING">>().toEqualTypeOf<false>()
    expectTypeOf<Supports<DialectOf<typeof pg16>, "MERGE_RETURNING">>().toEqualTypeOf<false>()
    expectTypeOf<Supports<DialectOf<typeof pg17>, "MERGE_RETURNING">>().toEqualTypeOf<true>()
  })

  it("mysql flavor mariadb: RETURNING on INSERT and DELETE, UPDATE from 13.0", () => {
    type Maria = DialectOf<typeof mariadb>
    type Maria13 = DialectOf<typeof mariadb13>
    expectTypeOf<Supports<"mysql", "RETURNING">>().toEqualTypeOf<false>()
    expectTypeOf<Supports<Maria, "RETURNING">>().toEqualTypeOf<true>()
    expectTypeOf<Supports<Maria, "RETURNING_DELETE">>().toEqualTypeOf<true>()
    expectTypeOf<Supports<Maria, "RETURNING_UPDATE">>().toEqualTypeOf<false>()
    expectTypeOf<Supports<Maria13, "RETURNING_UPDATE">>().toEqualTypeOf<true>()
  })

  it("a dialect without a literal keeps the answer of its name", () => {
    expectTypeOf<Supports<"pg", "RETURNING">>().toEqualTypeOf<true>()
    expectTypeOf<Supports<"mssql", "MERGE_RETURNING">>().toEqualTypeOf<true>()
    expectTypeOf<Supports<"sqlite", "MERGE_RETURNING">>().toEqualTypeOf<false>()
    expectTypeOf<Supports<"mssql", "RETURNING_UPDATE">>().toEqualTypeOf<false>()
  })

  it("the wide dialect is neither, so generic code still compiles", () => {
    expectTypeOf<Supports<"pg" | "mysql", "RETURNING">>().toEqualTypeOf<boolean>()
  })

  it("the dialect keeps its name", () => {
    expectTypeOf(pg17).toExtend<Dialect<"pg">>()
    expectTypeOf(mariadb).toExtend<Dialect<"mysql">>()
    expectTypeOf(pgDialect()).toEqualTypeOf<Dialect<"pg">>()
    expectTypeOf(mysqlDialect()).toEqualTypeOf<Dialect<"mysql">>()
    expectTypeOf(mysqlDialect({ flavor: "mysql" })).toEqualTypeOf<Dialect<"mysql">>()
  })

  it("a version in a string variable gives the type of the oldest version", () => {
    const version: string = "17"
    const wide = pgDialect({ version })
    expectTypeOf(wide).toEqualTypeOf<Dialect<"pg">>()
    expect(wide.version.major).toBe(17)
  })
})

describe("the builders follow the literal", () => {
  const maria = makeWrite(mariadb)
  const maria13 = makeWrite(mariadb13)
  const mysql = makeWrite(dialects.mysql)
  const ann = { name: "Ann", age: 30, tenant_id: 1 }

  it("INSERT and DELETE ... RETURNING compile on MariaDB, UPDATE needs 13.0, MySQL has none", () => {
    typeOnly(() => {
      maria.w.insertInto("users").values(ann).returning("id")
      maria.w.deleteFrom("users").allRows().returning("id")
      maria13.w.update("users").set({ name: "x" }).allRows().returning("id")
      // @ts-expect-error RETURNING on UPDATE is not available before MariaDB 13.0
      maria.w.update("users").set({ name: "x" }).allRows().returning("id")
      // @ts-expect-error RETURNING is not available on mysql
      mysql.w.insertInto("users").values(ann).returning("id")
    })
    expect(true).toBe(true)
  })

  it("MERGE ... RETURNING compiles on pg 17, not on 15 or 16", () => {
    typeOnly(() => {
      makeWrite(pg17)
        .w.mergeInto("users")
        .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
        .whenMatched()
        .delete()
        .returning("id")
      // @ts-expect-error RETURNING / OUTPUT on MERGE is not available before PostgreSQL 17
      makeWrite(pg16)
        .w.mergeInto("users")
        .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
        .whenMatched()
        .delete()
        .returning("id")
      // @ts-expect-error RETURNING / OUTPUT on MERGE is not available before PostgreSQL 17
      makeWrite(pg15)
        .w.mergeInto("users")
        .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
        .whenMatched()
        .delete()
        .returning("id")
    })
    expect(true).toBe(true)
  })
})

describe("TypedSince agrees with FEATURES", () => {
  const minimum = { pg: "15", mariadb: "10.11" } as const
  const typed: { [F in keyof TypedSince]: Partial<Record<"pg" | "mariadb", string>> } = {
    MERGE_RETURNING: { pg: "17" },
    RETURNING: { mariadb: "10.11" },
    RETURNING_DELETE: { mariadb: "10.11" },
    RETURNING_UPDATE: { mariadb: "13.0" },
  }

  const major = (v: string): number[] => v.split(".").map(Number)
  const later = (a: string, b: string): string => {
    const [a0 = 0, a1 = 0] = major(a)
    const [b0 = 0, b1 = 0] = major(b)
    return a0 > b0 || (a0 === b0 && a1 >= b1) ? a : b
  }

  it("each typed version is the real first version, or the minimum when that is older", () => {
    for (const [feature, engines] of Object.entries(typed)) {
      const since = FEATURES[feature as keyof TypedSince].since as Record<string, string>
      for (const [engine, value] of Object.entries(engines)) {
        const real = since[engine]
        expect(real, `${feature} on ${engine}`).toBeDefined()
        expect(value, `${feature} on ${engine}`).toBe(
          later(real!, minimum[engine as keyof typeof minimum]),
        )
      }
    }
  })

  it("every engine of a typed feature that is not typed is decided by dialects", () => {
    for (const feature of Object.keys(typed) as (keyof TypedSince)[]) {
      expect(FEATURES[feature].dialects.length).toBeGreaterThan(0)
    }
  })
})
