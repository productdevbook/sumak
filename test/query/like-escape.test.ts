import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidArgumentError } from "../../src/errors.ts"
import { escapeLike } from "../../src/index.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  casing: "snake_case",
  tables: { users: { id: serial().primaryKey(), fullName: text() } },
})

const dialects = {
  pg: pgDialect(),
  mysql: mysqlDialect(),
  sqlite: sqliteDialect(),
  mssql: mssqlDialect(),
}

describe("escapeLike", () => {
  it("escapes the wildcards, the bracket and the escape itself", () => {
    expect(escapeLike("50%_off")).toBe("50\\%\\_off")
    expect(escapeLike("a\\b[c]")).toBe("a\\\\b\\[c]")
    expect(escapeLike("a!b%", "!")).toBe("a!!b!%")
    expect(escapeLike("plain")).toBe("plain")
  })

  it.each(["", "ab", "\0", "%", "_", "["])("rejects the escape %j", (escape) => {
    expect(() => escapeLike("x", escape)).toThrow(InvalidArgumentError)
  })
})

describe("like(pattern, { escape })", () => {
  const where = (name: keyof typeof dialects) =>
    sumak({ dialect: dialects[name], schema } as never) as never as {
      selectFrom: (t: "users") => {
        select: (c: "id") => {
          where: (f: (s: any) => unknown) => { toSQL: () => { sql: string; params: unknown[] } }
        }
      }
    }

  const sqlOf = (name: keyof typeof dialects, opts?: { escape?: string; negate?: boolean }) =>
    where(name)
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.fullName.like(escapeLike("5%", opts?.escape), opts))
      .toSQL()

  it("prints ESCAPE after the bound pattern on every dialect", () => {
    expect(sqlOf("pg", { escape: "\\" })).toEqual({
      sql: 'SELECT "id" FROM "users" WHERE ("full_name" LIKE $1 ESCAPE \'\\\')',
      params: ["5\\%"],
    })
    expect(sqlOf("mysql", { escape: "\\" }).sql).toBe(
      "SELECT `id` FROM `users` WHERE (`full_name` LIKE ? ESCAPE '\\\\')",
    )
    expect(sqlOf("sqlite", { escape: "!" }).sql).toBe(
      'SELECT "id" FROM "users" WHERE ("full_name" LIKE ? ESCAPE \'!\')',
    )
    expect(sqlOf("mssql", { escape: "!", negate: true }).sql).toBe(
      "SELECT [id] FROM [users] WHERE ([full_name] NOT LIKE @p0 ESCAPE N'!')",
    )
  })

  it("prints no ESCAPE without the option", () => {
    expect(sqlOf("pg").sql).toBe('SELECT "id" FROM "users" WHERE ("full_name" LIKE $1)')
  })

  it("rejects a bad escape when the expression is built", () => {
    expect(() => sqlOf("pg", { escape: "ab" })).toThrow(InvalidArgumentError)
  })
})
