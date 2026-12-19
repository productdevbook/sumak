import { describe, expect, it } from "vitest"

import { compileDDL, ddl } from "../../src/ddl.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { IdentifierTooLongError, SumakError } from "../../src/errors.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { quoteAlias, quoteIdentifier } from "../../src/utils/identifier.ts"

const dialects = {
  pg: () => pgDialect(),
  mysql: () => mysqlDialect(),
  sqlite: sqliteDialect,
  mssql: mssqlDialect,
} as const

const dbFor = (name: keyof typeof dialects, longColumn = "x") =>
  sumak({
    dialect: dialects[name](),
    schema: defineSchema({
      tables: {
        users: {
          id: serial().primaryKey(),
          nickName: text().name("nick"),
          wide: integer().name(longColumn),
        },
      },
    }),
  })

const alias = (name: keyof typeof dialects, as: string) =>
  dbFor(name)
    .selectFrom("users")
    .select(({ users }) => ({ [as]: users.id }))
    .toSQL()

function thrown(run: () => unknown): IdentifierTooLongError {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(IdentifierTooLongError)
    return error as IdentifierTooLongError
  }
  throw new Error("did not throw")
}

describe("identifier length on pg counts UTF-8 bytes", () => {
  it("accepts 63 bytes and refuses 64", () => {
    expect(alias("pg", "a".repeat(63)).sql).toContain(`AS "${"a".repeat(63)}"`)
    const error = thrown(() => alias("pg", "a".repeat(64)))
    expect(error).toMatchObject({
      dialect: "pg",
      identifier: "a".repeat(64),
      limit: 63,
      unit: "bytes",
      code: "SUMAK_DIALECT_IDENTIFIER_LENGTH",
    })
    expect(error).toBeInstanceOf(SumakError)
    expect(error.message).toBe(
      `The name "${"a".repeat(64)}" is 64 bytes long; pg allows 63. Use a shorter name.`,
    )
  })

  it("counts a multibyte name by its bytes, not its characters", () => {
    expect(alias("pg", "é".repeat(31)).sql).toContain("AS")
    expect(thrown(() => alias("pg", "é".repeat(32)))).toMatchObject({ limit: 63, unit: "bytes" })
    expect(thrown(() => alias("pg", "日".repeat(22))).message).toContain("66 bytes")
    expect(alias("pg", "日".repeat(21)).sql).toContain("AS")
    expect(alias("pg", "😀".repeat(15)).sql).toContain("AS")
    expect(() => alias("pg", "😀".repeat(16))).toThrow(IdentifierTooLongError)
  })

  it("checks a column whose database name is long, not its key", () => {
    expect(() => dbFor("pg", "c".repeat(64)).selectFrom("users").select("wide").toSQL()).toThrow(
      IdentifierTooLongError,
    )
    expect(dbFor("pg", "c".repeat(63)).selectFrom("users").select("wide").toSQL().sql).toContain(
      "c".repeat(63),
    )
  })

  it("checks a name the user wrote for a table, a column and an index", () => {
    expect(() => quoteIdentifier("t".repeat(64), "pg")).toThrow(IdentifierTooLongError)
    expect(() =>
      compileDDL(
        dbFor("pg"),
        ddl(dbFor("pg")).createIndex("i".repeat(64)).on("users").column("nick").build(),
      ),
    ).toThrow(IdentifierTooLongError)
  })
})

describe("identifier length on the other engines counts characters", () => {
  it("mysql: 64 characters for a name, 255 for an alias", () => {
    expect(quoteIdentifier("é".repeat(64), "mysql")).toBe(`\`${"é".repeat(64)}\``)
    expect(thrown(() => quoteIdentifier("a".repeat(65), "mysql"))).toMatchObject({
      dialect: "mysql",
      limit: 64,
      unit: "characters",
    })
    expect(alias("mysql", "a".repeat(255)).sql).toContain("a".repeat(255))
    expect(thrown(() => alias("mysql", "a".repeat(256)))).toMatchObject({
      limit: 255,
      unit: "characters",
    })
  })

  it("mysql: a qualifier that may be an alias has the alias limit", () => {
    const db = dbFor("mysql")
    const long = "a".repeat(100)
    const sql = db.selectFrom("users", long).select("id").toSQL().sql
    expect(sql).toContain(`AS \`${long}\``)
  })

  it("mssql: 128 characters", () => {
    expect(quoteIdentifier("a".repeat(128), "mssql")).toHaveLength(130)
    expect(thrown(() => quoteIdentifier("a".repeat(129), "mssql"))).toMatchObject({
      dialect: "mssql",
      limit: 128,
      unit: "characters",
    })
    expect(thrown(() => alias("mssql", "a".repeat(129))).limit).toBe(128)
  })

  it("sqlite states no limit", () => {
    expect(quoteIdentifier("a".repeat(5000), "sqlite")).toHaveLength(5002)
    expect(alias("sqlite", "a".repeat(5000)).sql).toContain("a".repeat(5000))
  })

  it("quoteAlias applies the alias limit of the engine", () => {
    expect(() => quoteAlias("a".repeat(64), "pg")).toThrow(IdentifierTooLongError)
    expect(quoteAlias("a".repeat(64), "mysql")).toHaveLength(66)
  })
})
