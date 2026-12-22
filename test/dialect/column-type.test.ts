import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"

const dialects = {
  pg: pgDialect(),
  mysql: mysqlDialect(),
  mariadb: mysqlDialect({ flavor: "mariadb" }),
  sqlite: sqliteDialect(),
  mssql: mssqlDialect(),
}

type Args = Parameters<(typeof dialects)["pg"]["columnType"]>

const typesOf = (...args: Args): Record<string, string> =>
  Object.fromEntries(
    Object.entries(dialects).map(([name, dialect]) => [name, dialect.columnType(...args).type]),
  )

describe("dialect.columnType()", () => {
  it("gives the type of its own database", () => {
    expect(typesOf("uuid")).toEqual({
      pg: "uuid",
      mysql: "char(36)",
      mariadb: "char(36)",
      sqlite: "text",
      mssql: "uniqueidentifier",
    })
  })

  it("limits a text to its values where the database has a type for that", () => {
    const type = { pg: "text", mysql: "enum('a','b')", mariadb: "enum('a','b')", sqlite: "text" }
    expect(typesOf("text", undefined, { oneOf: ["a", "b"] })).toEqual({
      ...type,
      mssql: "nvarchar(max)",
    })
    expect(typesOf("mood", undefined, { oneOf: ["a", "b"], enumName: "mood" })).toEqual({
      ...type,
      pg: "mood",
      mssql: "nvarchar(max)",
    })
  })

  it("takes the type a column names for the database, and refuses one without", () => {
    expect(dialects.mssql.columnType("money", { mssql: "nvarchar(max)" })).toEqual({
      type: "nvarchar(max)",
      trailing: [],
      unkeyable: true,
    })
    expect(() => dialects.pg.columnType("money", { mssql: "money" })).toThrow(
      UnsupportedDialectFeatureError,
    )
  })

  it("prints the types of a STRICT table on SQLite", () => {
    expect(dialects.sqlite.columnType("bigint", undefined, { strict: true }).type).toBe("INTEGER")
    expect(dialects.sqlite.columnType("x", { sqlite: "blob" }, { strict: true }).type).toBe("BLOB")
  })

  it("refuses a type only PostgreSQL has", () => {
    expect(dialects.pg.columnType("text[]").type).toBe("text[]")
    for (const name of ["mysql", "mariadb", "sqlite", "mssql"] as const) {
      expect(() => dialects[name].columnType("text[]"), name).toThrow(
        "only PostgreSQL has this type",
      )
    }
  })
})
