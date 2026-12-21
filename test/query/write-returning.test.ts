import { describe, it } from "vitest"

import { expectWrite } from "./write-fixture.ts"

describe("RETURNING / OUTPUT over several tables", () => {
  it("UPDATE FROM keeps the target qualified next to a joined table", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .from("posts", "p")
          .set(({ p }) => ({ name: p.title }))
          .where(({ users, p }) => p.user_id.eq(users.id))
          .returning(({ users, p }) => ({ id: users.id, title: p.title })),
      {
        pg: [
          'UPDATE "users" SET "name" = "p"."title" FROM "posts" AS "p" WHERE ("p"."user_id" = "users"."id") RETURNING "users"."id" AS "id", "p"."title" AS "title"',
        ],
        mysql: { throws: "RETURNING on UPDATE is not supported in mysql" },
        sqlite: {
          throws:
            'RETURNING a column of "p" (SQLite returns columns of the changed table only) is not supported in sqlite',
        },
        mssql: [
          "UPDATE [users] SET [name] = [p].[title] OUTPUT INSERTED.[id] AS [id], [p].[title] AS [title] FROM [posts] AS [p] WHERE ([p].[user_id] = [users].[id])",
        ],
      },
    )
  })

  it("UPDATE FROM returns an expression of the target and the joined table", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .from("posts", "p")
          .set({ name: "x" })
          .where(({ users, p }) => p.user_id.eq(users.id))
          .returning(({ users, p }) => ({ next: users.age.add(1), title: p.title })),
      {
        pg: [
          'UPDATE "users" SET "name" = $1 FROM "posts" AS "p" WHERE ("p"."user_id" = "users"."id") RETURNING ("users"."age" + $2) AS "next", "p"."title" AS "title"',
          ["x", 1],
        ],
        mysql: { throws: "RETURNING on UPDATE is not supported in mysql" },
        sqlite: {
          throws:
            'RETURNING a column of "p" (SQLite returns columns of the changed table only) is not supported in sqlite',
        },
        mssql: [
          "UPDATE [users] SET [name] = @p0 OUTPUT (INSERTED.[age] + @p1) AS [next], [p].[title] AS [title] FROM [posts] AS [p] WHERE ([p].[user_id] = [users].[id])",
          ["x", 1],
        ],
      },
    )
  })

  it("UPDATE FROM with the string form of a column only the target has", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .from("posts", "p")
          .set({ name: "x" })
          .where(({ users, p }) => p.user_id.eq(users.id))
          .returning("email", "name"),
      {
        pg: [
          'UPDATE "users" SET "name" = $1 FROM "posts" AS "p" WHERE ("p"."user_id" = "users"."id") RETURNING "email", "name"',
          ["x"],
        ],
        mysql: { throws: "RETURNING on UPDATE is not supported in mysql" },
        sqlite: [
          'UPDATE "users" SET "name" = ? FROM "posts" AS "p" WHERE ("p"."user_id" = "users"."id") RETURNING "email", "name"',
          ["x"],
        ],
        mssql: [
          "UPDATE [users] SET [name] = @p0 OUTPUT INSERTED.[email], INSERTED.[name] FROM [posts] AS [p] WHERE ([p].[user_id] = [users].[id])",
          ["x"],
        ],
      },
    )
  })

  it("UPDATE FROM returningAll", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .from("posts", "p")
          .set({ name: "x" })
          .where(({ users, p }) => p.user_id.eq(users.id))
          .returningAll(),
      {
        pg: [
          'UPDATE "users" SET "name" = $1 FROM "posts" AS "p" WHERE ("p"."user_id" = "users"."id") RETURNING "users".*',
          ["x"],
        ],
        mysql: { throws: "RETURNING on UPDATE is not supported in mysql" },
        sqlite: [
          'UPDATE "users" SET "name" = ? FROM "posts" AS "p" WHERE ("p"."user_id" = "users"."id") RETURNING *',
          ["x"],
        ],
        mssql: [
          "UPDATE [users] SET [name] = @p0 OUTPUT INSERTED.* FROM [posts] AS [p] WHERE ([p].[user_id] = [users].[id])",
          ["x"],
        ],
      },
    )
  })

  it("UPDATE returns an expression of the target", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .set({ name: "x" })
          .allRows()
          .returning(({ users }) => ({ next: users.age.add(1) })),
      {
        pg: ['UPDATE "users" SET "name" = $1 RETURNING ("age" + $2) AS "next"', ["x", 1]],
        mysql: { throws: "RETURNING on UPDATE is not supported in mysql" },
        sqlite: ['UPDATE "users" SET "name" = ? RETURNING ("age" + ?) AS "next"', ["x", 1]],
        mssql: [
          "UPDATE [users] SET [name] = @p0 OUTPUT (INSERTED.[age] + @p1) AS [next]",
          ["x", 1],
        ],
      },
    )
  })

  it("DELETE USING keeps the target qualified next to a joined table", () => {
    expectWrite(
      (w) =>
        w
          .deleteFrom("users")
          .using("posts", "p")
          .where(({ users, p }) => p.user_id.eq(users.id))
          .returning(({ users, p }) => ({ id: users.id, title: p.title })),
      {
        pg: [
          'DELETE FROM "users" USING "posts" AS "p" WHERE ("p"."user_id" = "users"."id") RETURNING "users"."id" AS "id", "p"."title" AS "title"',
        ],
        mysql: { throws: "RETURNING on DELETE is not supported in mysql" },
        sqlite: {
          throws:
            'RETURNING a column of "p" (SQLite returns columns of the changed table only) is not supported in sqlite',
        },
        mssql: [
          "DELETE [users] OUTPUT DELETED.[id] AS [id], [p].[title] AS [title] FROM [users] CROSS JOIN [posts] AS [p] WHERE ([p].[user_id] = [users].[id])",
        ],
      },
    )
  })

  it("DELETE JOIN keeps the target qualified next to a joined table", () => {
    expectWrite(
      (w) =>
        w
          .deleteFrom("users")
          .innerJoin("posts", "p", ({ users, p }) => p.user_id.eq(users.id))
          .where(({ p }) => p.views.gt(1))
          .returning(({ users, p }) => ({ id: users.id, title: p.title })),
      {
        pg: [
          'DELETE FROM "users" USING "posts" AS "p" WHERE (("p"."user_id" = "users"."id") AND ("p"."views" > $1)) RETURNING "users"."id" AS "id", "p"."title" AS "title"',
          [1],
        ],
        mysql: { throws: "RETURNING on DELETE is not supported in mysql" },
        sqlite: {
          throws:
            'RETURNING a column of "p" (SQLite returns columns of the changed table only) is not supported in sqlite',
        },
        mssql: [
          "DELETE [users] OUTPUT DELETED.[id] AS [id], [p].[title] AS [title] FROM [users] INNER JOIN [posts] AS [p] ON ([p].[user_id] = [users].[id]) WHERE ([p].[views] > @p0)",
          [1],
        ],
      },
    )
  })

  it("DELETE returns an expression of the target", () => {
    expectWrite(
      (w) =>
        w
          .deleteFrom("users")
          .where(({ users }) => users.id.eq(1))
          .returning(({ users }) => ({ next: users.age.add(1) })),
      {
        pg: ['DELETE FROM "users" WHERE ("id" = $1) RETURNING ("age" + $2) AS "next"', [1, 1]],
        mysql: { throws: "RETURNING on DELETE is not supported in mysql" },
        sqlite: ['DELETE FROM "users" WHERE ("id" = ?) RETURNING ("age" + ?) AS "next"', [1, 1]],
        mssql: [
          "DELETE FROM [users] OUTPUT (DELETED.[age] + @p0) AS [next] WHERE ([id] = @p1)",
          [1, 1],
        ],
      },
    )
  })

  it("INSERT returns an expression of the inserted row", () => {
    expectWrite(
      (w) =>
        w
          .insertInto("users")
          .values({ name: "a", age: 1, tenant_id: 1 })
          .returning(({ users }) => ({ next: users.age.add(1) })),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES ($1, $2, $3) RETURNING ("age" + $4) AS "next"',
          ["a", 1, 1, 1],
        ],
        mysql: { throws: "RETURNING is not supported in mysql" },
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES (?, ?, ?) RETURNING ("age" + ?) AS "next"',
          ["a", 1, 1, 1],
        ],
        mssql: [
          "INSERT INTO [users] ([name], [age], [tenant_id]) OUTPUT (INSERTED.[age] + @p0) AS [next] VALUES (@p1, @p2, @p3)",
          [1, "a", 1, 1],
        ],
      },
    )
  })

  it("MERGE returns target and source columns in one expression list", () => {
    expectWrite(
      (w) =>
        w
          .mergeInto("users")
          .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
          .whenMatched()
          .update({ name: "x" })
          .returning(({ users, s }) => ({ id: users.id, who: s.name, next: users.age.add(1) })),
      {
        pg: [
          'MERGE INTO "users" USING "staging" AS "s" ON ("s"."email" = "users"."email") WHEN MATCHED THEN UPDATE SET "name" = $1 RETURNING "users"."id" AS "id", "s"."name" AS "who", ("users"."age" + $2) AS "next"',
          ["x", 1],
        ],
        mysql: { throws: "MERGE INTO (use INSERT ... ON DUPLICATE KEY UPDATE on MySQL) is not su" },
        sqlite: {
          throws: "MERGE INTO (use INSERT ... ON CONFLICT DO UPDATE on SQLite) is not sup",
        },
        mssql: [
          "MERGE INTO [users] USING [staging] AS [s] ON ([s].[email] = [users].[email]) WHEN MATCHED THEN UPDATE SET [name] = @p0 OUTPUT INSERTED.[id] AS [id], [s].[name] AS [who], (INSERTED.[age] + @p1) AS [next];",
          ["x", 1],
        ],
      },
    )
  })

  it("MERGE returning a column of the target by name", () => {
    expectWrite(
      (w) =>
        w
          .mergeInto("users")
          .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
          .whenMatched()
          .delete()
          .returning("id"),
      {
        pg: [
          'MERGE INTO "users" USING "staging" AS "s" ON ("s"."email" = "users"."email") WHEN MATCHED THEN DELETE RETURNING "id"',
        ],
        mysql: { throws: "MERGE INTO (use INSERT ... ON DUPLICATE KEY UPDATE on MySQL) is not su" },
        sqlite: {
          throws: "MERGE INTO (use INSERT ... ON CONFLICT DO UPDATE on SQLite) is not sup",
        },
        mssql: [
          "MERGE INTO [users] USING [staging] AS [s] ON ([s].[email] = [users].[email]) WHEN MATCHED THEN DELETE OUTPUT INSERTED.[id];",
        ],
      },
    )
  })

  it("MERGE returningAll", () => {
    expectWrite(
      (w) =>
        w
          .mergeInto("users")
          .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
          .whenMatched()
          .delete()
          .returningAll(),
      {
        pg: [
          'MERGE INTO "users" USING "staging" AS "s" ON ("s"."email" = "users"."email") WHEN MATCHED THEN DELETE RETURNING "users".*',
        ],
        mysql: { throws: "MERGE INTO (use INSERT ... ON DUPLICATE KEY UPDATE on MySQL) is not su" },
        sqlite: {
          throws: "MERGE INTO (use INSERT ... ON CONFLICT DO UPDATE on SQLite) is not sup",
        },
        mssql: [
          "MERGE INTO [users] USING [staging] AS [s] ON ([s].[email] = [users].[email]) WHEN MATCHED THEN DELETE OUTPUT INSERTED.*;",
        ],
      },
    )
  })

  it("DELETE with ORDER BY and LIMIT", () => {
    expectWrite(
      (w) =>
        w
          .deleteFrom("users")
          .where(({ users }) => users.id.gt(1))
          .orderBy("age", "DESC")
          .limit(3),
      {
        pg: [
          'WITH "sumak_rows" AS MATERIALIZED (SELECT "id" FROM "users" WHERE ("id" > $1) ORDER BY "age" DESC LIMIT $2 FOR UPDATE) DELETE FROM "users" WHERE ("id") IN (SELECT "id" FROM "sumak_rows")',
          [1, 3],
        ],
        mysql: ["DELETE FROM `users` WHERE (`id` > ?) ORDER BY `age` DESC LIMIT ?", [1, 3]],
        sqlite: ['DELETE FROM "users" WHERE ("id" > ?) ORDER BY "age" DESC LIMIT ?', [1, 3]],
        mssql: [
          "WITH [sumak_rows] AS (SELECT TOP (@p0) * FROM [users] WHERE ([id] > @p1) ORDER BY [age] DESC) DELETE FROM [sumak_rows]",
          [3, 1],
        ],
      },
    )
  })

  it("DELETE ORDER BY by callback", () => {
    expectWrite(
      (w) =>
        w
          .deleteFrom("users")
          .allRows()
          .orderBy(({ users }) => users.age.desc())
          .limit(3),
      {
        pg: [
          'WITH "sumak_rows" AS MATERIALIZED (SELECT "id" FROM "users" ORDER BY "age" DESC LIMIT $1 FOR UPDATE) DELETE FROM "users" WHERE ("id") IN (SELECT "id" FROM "sumak_rows")',
          [3],
        ],
        mysql: ["DELETE FROM `users` ORDER BY `age` DESC LIMIT ?", [3]],
        sqlite: ['DELETE FROM "users" ORDER BY "age" DESC LIMIT ?', [3]],
        mssql: [
          "WITH [sumak_rows] AS (SELECT TOP (@p0) * FROM [users] ORDER BY [age] DESC) DELETE FROM [sumak_rows]",
          [3],
        ],
      },
    )
  })

  it("DELETE ORDER BY cannot be combined with a join", () => {
    expectWrite(
      (w) =>
        w
          .deleteFrom("users")
          .innerJoin("posts", "p", ({ users, p }) => p.user_id.eq(users.id))
          .allRows()
          .limit(3),
      {
        pg: { throws: "DELETE ... ORDER BY / LIMIT cannot be combined with joins or USING." },
        mysql: { throws: "DELETE ... ORDER BY / LIMIT cannot be combined with joins or USING." },
        sqlite: { throws: "DELETE ... ORDER BY / LIMIT cannot be combined with joins or USING." },
        mssql: { throws: "DELETE ... ORDER BY / LIMIT cannot be combined with joins or USING." },
      },
    )
  })

  it("INSERT DEFAULT VALUES", () => {
    expectWrite((w) => w.insertInto("users").defaultValues(), {
      pg: ['INSERT INTO "users" DEFAULT VALUES'],
      mysql: ["INSERT INTO `users` () VALUES ()"],
      sqlite: ['INSERT INTO "users" DEFAULT VALUES'],
      mssql: ["INSERT INTO [users] DEFAULT VALUES"],
    })
  })
})
