import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidConfigError, ParameterLimitError, SumakError } from "../../src/errors.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      nickName: text().name("nick"),
      loginCount: integer().name("login_count"),
    },
  },
})

const dialects = {
  pg: () => pgDialect(),
  mysql: () => mysqlDialect(),
  sqlite: sqliteDialect,
  mssql: mssqlDialect,
} as const

const make = (name: keyof typeof dialects, extra: { maxParameters?: number } = {}) =>
  sumak({ dialect: dialects[name](), schema, ...extra })

const ids = (n: number) => Array.from({ length: n }, (_, i) => i)
const rows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ nickName: `n${i}`, loginCount: i }))

const insert = (db: ReturnType<typeof make>, n: number) => db.insertInto("users").values(rows(n))
const selectIn = (db: ReturnType<typeof make>, n: number) =>
  db
    .selectFrom("users")
    .select("id")
    .where(({ users }) => users.id.in(ids(n)))

function catchError(run: () => unknown): ParameterLimitError {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(ParameterLimitError)
    return error as ParameterLimitError
  }
  throw new Error("did not throw")
}

describe("the bind-parameter limit", () => {
  it("throws on pg with the statement, the count and the limit", () => {
    const error = catchError(() => insert(make("pg"), 35000).toSQL())
    expect(error.message).toBe(
      'INSERT INTO "users" binds 70000 parameters; pg allows 65535. Split the rows into several inserts',
    )
    expect(error).toBeInstanceOf(SumakError)
    expect(error.code).toBe("SUMAK_DIALECT_PARAM_LIMIT")
    expect(error).toMatchObject({ dialect: "pg", limit: 65535, count: 70000, kind: "parameters" })
  })

  it("accepts 65535 parameters on pg and refuses 65536", () => {
    expect(selectIn(make("pg"), 65535).toSQL().params).toHaveLength(65535)
    expect(catchError(() => selectIn(make("pg"), 65536).toSQL())).toMatchObject({
      limit: 65535,
      count: 65536,
    })
  })

  it("names the statement kind", () => {
    const db = make("pg")
    expect(catchError(() => selectIn(db, 70000).toSQL()).message).toBe(
      "SELECT binds 70000 parameters; pg allows 65535. Split it into smaller statements",
    )
    expect(
      catchError(() =>
        db
          .update("users")
          .set({ nickName: "x" })
          .where(({ users }) => users.id.in(ids(70000)))
          .toSQL(),
      ).message,
    ).toBe(
      'UPDATE "users" binds 70001 parameters; pg allows 65535. Split it into smaller statements',
    )
    expect(
      catchError(() =>
        db
          .deleteFrom("users")
          .where(({ users }) => users.id.in(ids(70000)))
          .toSQL(),
      ).message,
    ).toBe(
      'DELETE FROM "users" binds 70000 parameters; pg allows 65535. Split it into smaller statements',
    )
  })

  it("holds on mysql, sqlite and mssql with their own limits", () => {
    expect(catchError(() => selectIn(make("mysql"), 65536).toSQL())).toMatchObject({
      dialect: "mysql",
      limit: 65535,
    })
    expect(selectIn(make("sqlite"), 32766).toSQL().params).toHaveLength(32766)
    expect(catchError(() => selectIn(make("sqlite"), 32767).toSQL())).toMatchObject({
      dialect: "sqlite",
      limit: 32766,
      count: 32767,
    })
    expect(selectIn(make("mssql"), 2100).toSQL().params).toHaveLength(2100)
    expect(catchError(() => selectIn(make("mssql"), 2101).toSQL())).toMatchObject({
      dialect: "mssql",
      limit: 2100,
      count: 2101,
      kind: "parameters",
    })
  })

  it("is checked by every way to SQL: toCompiled and db.compile", () => {
    const db = make("mssql")
    expect(() => selectIn(db, 2101).toCompiled()).toThrow(ParameterLimitError)
    expect(() => db.compile(selectIn(db, 2101).build())).toThrow(ParameterLimitError)
  })

  it("can be lowered and raised with maxParameters", () => {
    expect(() => selectIn(make("pg", { maxParameters: 10 }), 11).toSQL()).toThrow(
      "SELECT binds 11 parameters; pg allows 10.",
    )
    expect(selectIn(make("pg", { maxParameters: 10 }), 10).toSQL().params).toHaveLength(10)
    expect(selectIn(make("mssql", { maxParameters: 5000 }), 3000).toSQL().params).toHaveLength(3000)
    expect(catchError(() => selectIn(make("pg", { maxParameters: 10 }), 11).toSQL()).limit).toBe(10)
  })

  it("keeps the limit of an instance made with db.use()", () => {
    const db = make("pg", { maxParameters: 4 }).use({ name: "noop" })
    expect(() => selectIn(db, 5).toSQL()).toThrow(ParameterLimitError)
  })

  it.each([0, -1, 1.5, Number.NaN, Infinity, "10"])("maxParameters %s is refused", (value) => {
    expect(() => make("pg", { maxParameters: value as never })).toThrow(InvalidConfigError)
  })
})

describe("the rows limit of INSERT … VALUES", () => {
  it("is 1000 on mssql, checked before the parameters", () => {
    expect(insert(make("mssql"), 1000).toSQL().params).toHaveLength(2000)
    const error = catchError(() => insert(make("mssql"), 1001).toSQL())
    expect(error.message).toBe(
      "INSERT INTO [users] has 1001 VALUES rows; mssql allows 1000. Split the rows into several inserts",
    )
    expect(error).toMatchObject({ dialect: "mssql", limit: 1000, count: 1001, kind: "rows" })
  })

  it("is not a limit on the other dialects", () => {
    for (const name of ["pg", "mysql", "sqlite"] as const) {
      expect(insert(make(name), 1001).toSQL().params).toHaveLength(2002)
    }
  })

  it("is checked on an insert of a single column too", () => {
    const db = sumak({
      dialect: mssqlDialect(),
      schema: defineSchema({ tables: { tags: { label: text().name("tag_label") } } }),
    })
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `t${i}` }))
    expect(db.insertInto("tags").values(many(1000)).toSQL().params).toHaveLength(1000)
    expect(() => db.insertInto("tags").values(many(1001)).toSQL()).toThrow(
      "INSERT INTO [tags] has 1001 VALUES rows",
    )
  })
})
