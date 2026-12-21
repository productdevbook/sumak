import { describe, expect, it } from "vitest"

import { placeholder } from "../../src/builder/compiled.ts"
import { InvalidArgumentError } from "../../src/errors.ts"
import { expectSql, roots } from "./fixture.ts"

describe("contains, startsWith and endsWith", () => {
  it("contains() binds the escaped text between wildcards", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .select("id")
          .where(({ users }) => users.name.contains("50%")),
      {
        pg: [`SELECT "id" FROM "users" WHERE ("name" LIKE $1 ESCAPE '\\')`, ["%50\\%%"]],
        mysql: ["SELECT `id` FROM `users` WHERE (`name` LIKE ? ESCAPE '\\\\')", ["%50\\%%"]],
        sqlite: [`SELECT "id" FROM "users" WHERE ("name" LIKE ? ESCAPE '\\')`, ["%50\\%%"]],
        mssql: ["SELECT [id] FROM [users] WHERE ([name] LIKE @p0 ESCAPE N'\\')", ["%50\\%%"]],
      },
    )
  })

  it("escapes the underscore, the bracket and the backslash", () => {
    const { params } = roots.mssql
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.name.contains("a_[b\\"))
      .toSQL()
    expect(params).toEqual(["%a\\_\\[b\\\\%"])
  })

  it("startsWith() and endsWith() have one wildcard", () => {
    const { sql, params } = roots.pg
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.name.startsWith("A_"))
      .where(({ users }) => users.email.endsWith("@x.io", { negate: true }))
      .toSQL()
    expect(sql).toBe(
      `SELECT "id" FROM "users" WHERE (("name" LIKE $1 ESCAPE '\\') AND ("email" NOT LIKE $2 ESCAPE '\\'))`,
    )
    expect(params).toEqual(["A\\_%", "%@x.io"])
  })

  it("insensitive ignores case the way like() does", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .select("id")
          .where(({ users }) => users.name.contains("ada", { insensitive: true, negate: true })),
      {
        pg: [`SELECT "id" FROM "users" WHERE ("name" NOT ILIKE $1 ESCAPE '\\')`, ["%ada%"]],
        mysql: [
          "SELECT `id` FROM `users` WHERE (LOWER(`name`) NOT LIKE LOWER(?) ESCAPE '\\\\')",
          ["%ada%"],
        ],
        sqlite: { throws: "which already ignores ASCII case" },
        mssql: [
          "SELECT [id] FROM [users] WHERE (LOWER([name]) NOT LIKE LOWER(@p0) ESCAPE N'\\')",
          ["%ada%"],
        ],
      },
    )
  })

  it("takes a string only", () => {
    const users = roots.pg.selectFrom("users").select("id")
    expect(() =>
      users.where(({ users: u }) =>
        // @ts-expect-error a placeholder cannot be escaped when the query is built
        u.name.contains(placeholder("q")),
      ),
    ).toThrow(InvalidArgumentError)
    expect(() => users.where(({ users: u }) => u.name.startsWith(null as never))).toThrow(
      ".startsWith() takes a string; got null.",
    )
    // @ts-expect-error a number column has no text to match
    expect(() => users.where(({ users: u }) => u.age.endsWith("1")).toSQL()).not.toThrow()
  })
})

describe("like() with another column", () => {
  it("prints the expression, unescaped", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .select("id")
          .where(({ users }) => users.name.like(users.email, { escape: "!" })),
      {
        pg: [`SELECT "id" FROM "users" WHERE ("name" LIKE "email" ESCAPE '!')`],
        mysql: ["SELECT `id` FROM `users` WHERE (`name` LIKE `email` ESCAPE '!')"],
        sqlite: [`SELECT "id" FROM "users" WHERE ("name" LIKE "email" ESCAPE '!')`],
        mssql: ["SELECT [id] FROM [users] WHERE ([name] LIKE [email] ESCAPE N'!')"],
      },
    )
  })

  it("refuses an expression that is not text", () => {
    const users = roots.pg.selectFrom("users").select("id")
    // @ts-expect-error age is a number
    expect(() => users.where(({ users: u }) => u.name.like(u.age)).toSQL()).not.toThrow()
  })
})
