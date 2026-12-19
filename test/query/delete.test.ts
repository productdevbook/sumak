import { describe, expect, it } from "vitest"

import { column } from "../../src/query/expression.ts"
import { expectWrite, roots } from "./write-fixture.ts"

describe("DELETE SQL on every dialect", () => {
  it("deletes a filtered row", () => {
    expectWrite((w) => w.deleteFrom("users").where(({ users }) => users.id.eq(1)), {
      pg: ['DELETE FROM "users" WHERE ("id" = $1)', [1]],
      mysql: ["DELETE FROM `users` WHERE (`id` = ?)", [1]],
      sqlite: ['DELETE FROM "users" WHERE ("id" = ?)', [1]],
      mssql: ["DELETE FROM [users] WHERE ([id] = @p0)", [1]],
    })
  })

  it("where twice ANDs", () => {
    expectWrite(
      (w) =>
        w
          .deleteFrom("users")
          .where(({ users }) => users.id.eq(1))
          .where(({ users }) => users.age.gt(18)),
      {
        pg: ['DELETE FROM "users" WHERE (("id" = $1) AND ("age" > $2))', [1, 18]],
        mysql: ["DELETE FROM `users` WHERE ((`id` = ?) AND (`age` > ?))", [1, 18]],
        sqlite: ['DELETE FROM "users" WHERE (("id" = ?) AND ("age" > ?))', [1, 18]],
        mssql: ["DELETE FROM [users] WHERE (([id] = @p0) AND ([age] > @p1))", [1, 18]],
      },
    )
  })

  it("without where it throws", () => {
    expectWrite((w) => w.deleteFrom("users"), {
      pg: {
        throws:
          'DELETE FROM "users" has no WHERE after compilation; call .allRows() to write every row',
      },
      mysql: {
        throws:
          "DELETE FROM `users` has no WHERE after compilation; call .allRows() to write every row",
      },
      sqlite: {
        throws:
          'DELETE FROM "users" has no WHERE after compilation; call .allRows() to write every row',
      },
      mssql: {
        throws:
          "DELETE FROM [users] has no WHERE after compilation; call .allRows() to write every row",
      },
    })
  })

  it("allRows opts in", () => {
    expectWrite((w) => w.deleteFrom("posts").allRows(), {
      pg: ['DELETE FROM "posts"'],
      mysql: ["DELETE FROM `posts`"],
      sqlite: ['DELETE FROM "posts"'],
      mssql: ["DELETE FROM [posts]"],
    })
  })

  it("using joins another table", () => {
    expectWrite(
      (w) =>
        w
          .deleteFrom("users")
          .using("posts", "p")
          .where(({ users, p }) => p.user_id.eq(users.id)),
      {
        pg: ['DELETE FROM "users" USING "posts" AS "p" WHERE ("p"."user_id" = "users"."id")'],
        mysql: { throws: "DELETE ... USING (use .innerJoin(other, on) — MySQL multi-table form i" },
        sqlite: {
          throws: "multi-table DELETE (SQLite has no USING / JOIN on DELETE — rewrite as ",
        },
        mssql: { throws: "DELETE ... USING (use .innerJoin(other, on) — SQL Server multi-table f" },
      },
    )
  })

  it("a second USING table throws", () => {
    expectWrite((w) => w.deleteFrom("users").using("posts", "p").using("staging", "s"), {
      pg: { throws: "DELETE ... USING takes one table: add the others with a subquery." },
      mysql: { throws: "DELETE ... USING takes one table: add the others with a subquery." },
      sqlite: { throws: "DELETE ... USING takes one table: add the others with a subquery." },
      mssql: { throws: "DELETE ... USING takes one table: add the others with a subquery." },
    })
  })

  it("innerJoin", () => {
    expectWrite(
      (w) =>
        w
          .deleteFrom("users")
          .innerJoin("posts", "p", ({ users, p }) => p.user_id.eq(users.id))
          .where(({ p }) => p.views.eq(0)),
      {
        pg: { throws: "DELETE … JOIN (PG has no JOIN on DELETE — use `.using(other)` and move" },
        mysql: [
          "DELETE `users` FROM `users` INNER JOIN `posts` AS `p` ON (`p`.`user_id` = `users`.`id`) WHERE (`p`.`views` = ?)",
          [0],
        ],
        sqlite: {
          throws: "multi-table DELETE (SQLite has no USING / JOIN on DELETE — rewrite as ",
        },
        mssql: [
          "DELETE [users] FROM [users] INNER JOIN [posts] AS [p] ON ([p].[user_id] = [users].[id]) WHERE ([p].[views] = @p0)",
          [0],
        ],
      },
    )
  })

  it("leftJoin", () => {
    expectWrite(
      (w) =>
        w
          .deleteFrom("users")
          .leftJoin("posts", "p", ({ users, p }) => p.user_id.eq(users.id))
          .where(({ p }) => p.id.isNull()),
      {
        pg: { throws: "DELETE … JOIN (PG has no JOIN on DELETE — use `.using(other)` and move" },
        mysql: [
          "DELETE `users` FROM `users` LEFT JOIN `posts` AS `p` ON (`p`.`user_id` = `users`.`id`) WHERE (`p`.`id` IS NULL)",
        ],
        sqlite: {
          throws: "multi-table DELETE (SQLite has no USING / JOIN on DELETE — rewrite as ",
        },
        mssql: [
          "DELETE [users] FROM [users] LEFT JOIN [posts] AS [p] ON ([p].[user_id] = [users].[id]) WHERE ([p].[id] IS NULL)",
        ],
      },
    )
  })

  it("returning names", () => {
    expectWrite(
      (w) =>
        w
          .deleteFrom("users")
          .where(({ users }) => users.id.eq(1))
          .returning("id", "name"),
      {
        pg: ['DELETE FROM "users" WHERE ("id" = $1) RETURNING "id", "name"', [1]],
        mysql: { throws: "RETURNING on DELETE is not supported in mysql" },
        sqlite: ['DELETE FROM "users" WHERE ("id" = ?) RETURNING "id", "name"', [1]],
        mssql: ["DELETE FROM [users] OUTPUT DELETED.[id], DELETED.[name] WHERE ([id] = @p0)", [1]],
      },
    )
  })

  it("returning a callback", () => {
    expectWrite(
      (w) =>
        w
          .deleteFrom("users")
          .where(({ users }) => users.id.eq(1))
          .returning(({ users }) => ({ ident: users.id })),
      {
        pg: ['DELETE FROM "users" WHERE ("id" = $1) RETURNING "id" AS "ident"', [1]],
        mysql: { throws: "RETURNING on DELETE is not supported in mysql" },
        sqlite: ['DELETE FROM "users" WHERE ("id" = ?) RETURNING "id" AS "ident"', [1]],
        mssql: ["DELETE FROM [users] OUTPUT DELETED.[id] AS [ident] WHERE ([id] = @p0)", [1]],
      },
    )
  })

  it("returningAll", () => {
    expectWrite(
      (w) =>
        w
          .deleteFrom("users")
          .where(({ users }) => users.id.eq(1))
          .returningAll(),
      {
        pg: ['DELETE FROM "users" WHERE ("id" = $1) RETURNING *', [1]],
        mysql: { throws: "RETURNING on DELETE is not supported in mysql" },
        sqlite: ['DELETE FROM "users" WHERE ("id" = ?) RETURNING *', [1]],
        mssql: ["DELETE FROM [users] OUTPUT DELETED.* WHERE ([id] = @p0)", [1]],
      },
    )
  })

  it("returning with a join", () => {
    expectWrite(
      (w) =>
        w
          .deleteFrom("users")
          .innerJoin("posts", "p", ({ users, p }) => p.user_id.eq(users.id))
          .where(({ p }) => p.views.eq(0))
          .returning("name"),
      {
        pg: { throws: "DELETE … JOIN (PG has no JOIN on DELETE — use `.using(other)` and move" },
        mysql: { throws: "RETURNING on DELETE is not supported in mysql" },
        sqlite: {
          throws: "multi-table DELETE (SQLite has no USING / JOIN on DELETE — rewrite as ",
        },
        mssql: [
          "DELETE [users] OUTPUT DELETED.[name] FROM [users] INNER JOIN [posts] AS [p] ON ([p].[user_id] = [users].[id]) WHERE ([p].[views] = @p0)",
          [0],
        ],
      },
    )
  })

  it("a CTE in front", () => {
    expectWrite(
      (w, q) =>
        w
          .deleteFrom("users")
          .with("s", q.selectFrom("staging").select("name"))
          .where(({ users }) => users.id.eq(1)),
      {
        pg: [
          'WITH "s" AS (SELECT "name" FROM "staging") DELETE FROM "users" WHERE ("id" = $1)',
          [1],
        ],
        mysql: [
          "WITH `s` AS (SELECT `name` FROM `staging`) DELETE FROM `users` WHERE (`id` = ?)",
          [1],
        ],
        sqlite: [
          'WITH "s" AS (SELECT "name" FROM "staging") DELETE FROM "users" WHERE ("id" = ?)',
          [1],
        ],
        mssql: [
          "WITH [s] AS (SELECT [name] FROM [staging]) DELETE FROM [users] WHERE ([id] = @p0)",
          [1],
        ],
      },
    )
  })

  it("a subquery in the where", () => {
    expectWrite(
      (w, q) =>
        w
          .deleteFrom("users")
          .where(({ users }) =>
            users.id.in(q.selectFrom("posts").select({ id: column<number>("user_id") })),
          ),
      {
        pg: ['DELETE FROM "users" WHERE ("id" IN (SELECT "user_id" AS "id" FROM "posts"))'],
        mysql: ["DELETE FROM `users` WHERE (`id` IN (SELECT `user_id` AS `id` FROM `posts`))"],
        sqlite: ['DELETE FROM "users" WHERE ("id" IN (SELECT "user_id" AS "id" FROM "posts"))'],
        mssql: ["DELETE FROM [users] WHERE ([id] IN (SELECT [user_id] AS [id] FROM [posts]))"],
      },
    )
  })
})

describe("DELETE builder", () => {
  it("is immutable", () => {
    const base = roots.pg.deleteFrom("users")
    const filtered = base.where(({ users }) => users.id.eq(1))
    expect(() => base.toSQL()).toThrow("WHERE")
    expect(filtered.toSQL().sql).toContain("WHERE")
  })

  it("builds a frozen DELETE node", () => {
    const node = roots.pg
      .deleteFrom("users")
      .where(({ users }) => users.id.eq(1))
      .build()
    expect(node.type).toBe("delete")
    expect(Object.isFrozen(node)).toBe(true)
  })

  it("allRows is only needed without a filter", () => {
    expect(() => roots.pg.deleteFrom("users").allRows().toSQL()).not.toThrow()
    expect(() =>
      roots.pg
        .deleteFrom("users")
        .where(({ users }) => users.id.eq(1))
        .allRows()
        .toSQL(),
    ).not.toThrow()
  })
})
