import { describe, expect, it } from "vitest"

import { QueryFlags } from "../../src/ast/nodes.ts"
import { count, sum } from "../../src/builder/aggregate.ts"
import { rowNumber } from "../../src/builder/eb.ts"
import { multiTenant, softDelete } from "../../src/plugin/factories.ts"
import { and, exists, expr, not, notExists, or, scalar, val } from "../../src/query/expression.ts"
import { dialects, expectSql, makeRoot, roots } from "./fixture.ts"

describe("SELECT SQL on every dialect", () => {
  it("selects columns and filters", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .select("id", "name")
          .where(({ users }) => users.id.eq(1)),
      {
        pg: ['SELECT "id", "name" FROM "users" WHERE ("id" = $1)', [1]],
        mysql: ["SELECT `id`, `name` FROM `users` WHERE (`id` = ?)", [1]],
        sqlite: ['SELECT "id", "name" FROM "users" WHERE ("id" = ?)', [1]],
        mssql: ["SELECT [id], [name] FROM [users] WHERE ([id] = @p0)", [1]],
      },
    )
  })

  it("repeated select adds columns", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .select("id")
          .select("name")
          .select({ n: expr(count()) }),
      {
        pg: ['SELECT "id", "name", COUNT(*) AS "n" FROM "users"'],
        mysql: ["SELECT `id`, `name`, COUNT(*) AS `n` FROM `users`"],
        sqlite: ['SELECT "id", "name", COUNT(*) AS "n" FROM "users"'],
        mssql: ["SELECT [id], [name], COUNT(*) AS [n] FROM [users]"],
      },
    )
  })

  it("selectAll on one table", () => {
    expectSql((q) => q.selectFrom("users").selectAll(), {
      pg: ['SELECT * FROM "users"'],
      mysql: ["SELECT * FROM `users`"],
      sqlite: ['SELECT * FROM "users"'],
      mssql: ["SELECT * FROM [users]"],
    })
  })

  it("selectAll of one joined table", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
          .selectAll("posts"),
      {
        pg: [
          'SELECT "posts".* FROM "users" INNER JOIN "posts" ON ("posts"."userId" = "users"."id")',
        ],
        mysql: [
          "SELECT `posts`.* FROM `users` INNER JOIN `posts` ON (`posts`.`userId` = `users`.`id`)",
        ],
        sqlite: [
          'SELECT "posts".* FROM "users" INNER JOIN "posts" ON ("posts"."userId" = "users"."id")',
        ],
        mssql: [
          "SELECT [posts].* FROM [users] INNER JOIN [posts] ON ([posts].[userId] = [users].[id])",
        ],
      },
    )
  })

  it("where twice is AND, orWhere is OR", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .select("id")
          .where(({ users }) => users.age.gt(18))
          .where(({ users }) => users.active.eq(true))
          .orWhere(({ users }) => users.name.like("a%")),
      {
        pg: [
          'SELECT "id" FROM "users" WHERE ((("age" > $1) AND ("active" = $2)) OR ("name" LIKE $3))',
          [18, true, "a%"],
        ],
        mysql: [
          "SELECT `id` FROM `users` WHERE (((`age` > ?) AND (`active` = ?)) OR (`name` LIKE ?))",
          [18, true, "a%"],
        ],
        sqlite: [
          'SELECT "id" FROM "users" WHERE ((("age" > ?) AND ("active" = ?)) OR ("name" LIKE ?))',
          [18, true, "a%"],
        ],
        mssql: [
          "SELECT [id] FROM [users] WHERE ((([age] > @p0) AND ([active] = @p1)) OR ([name] LIKE @p2))",
          [18, true, "a%"],
        ],
      },
    )
  })

  it("aggregate alias", () => {
    expectSql((q) => q.selectFrom("users").select({ n: count() }), {
      pg: ['SELECT COUNT(*) AS "n" FROM "users"'],
      mysql: ["SELECT COUNT(*) AS `n` FROM `users`"],
      sqlite: ['SELECT COUNT(*) AS "n" FROM "users"'],
      mssql: ["SELECT COUNT(*) AS [n] FROM [users]"],
    })
  })

  it("join with callback select", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
          .select(({ users, posts }) => ({ id: users.id, title: posts.title }))
          .where(({ posts }) => posts.views.gt(5)),
      {
        pg: [
          'SELECT "users"."id" AS "id", "posts"."title" AS "title" FROM "users" INNER JOIN "posts" ON (("posts"."userId" = "users"."id") AND ("posts"."views" > $1))',
          [5],
        ],
        mysql: [
          "SELECT `users`.`id` AS `id`, `posts`.`title` AS `title` FROM `users` INNER JOIN `posts` ON ((`posts`.`userId` = `users`.`id`) AND (`posts`.`views` > ?))",
          [5],
        ],
        sqlite: [
          'SELECT "users"."id" AS "id", "posts"."title" AS "title" FROM "users" INNER JOIN "posts" ON (("posts"."userId" = "users"."id") AND ("posts"."views" > ?))',
          [5],
        ],
        mssql: [
          "SELECT [users].[id] AS [id], [posts].[title] AS [title] FROM [users] INNER JOIN [posts] ON (([posts].[userId] = [users].[id]) AND ([posts].[views] > @p0))",
          [5],
        ],
      },
    )
  })

  it("where before a join is qualified once the join exists", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .where(({ users }) => users.age.gt(18))
          .leftJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
          .select("title"),
      {
        pg: [
          'SELECT "title" FROM "users" LEFT JOIN "posts" ON ("posts"."userId" = "users"."id") WHERE ("users"."age" > $1)',
          [18],
        ],
        mysql: [
          "SELECT `title` FROM `users` LEFT JOIN `posts` ON (`posts`.`userId` = `users`.`id`) WHERE (`users`.`age` > ?)",
          [18],
        ],
        sqlite: [
          'SELECT "title" FROM "users" LEFT JOIN "posts" ON ("posts"."userId" = "users"."id") WHERE ("users"."age" > ?)',
          [18],
        ],
        mssql: [
          "SELECT [title] FROM [users] LEFT JOIN [posts] ON ([posts].[userId] = [users].[id]) WHERE ([users].[age] > @p0)",
          [18],
        ],
      },
    )
  })

  it("left, right, full and cross joins", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .leftJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
          .rightJoin("tags", ({ posts, tags }) => tags.postId.eq(posts.id))
          .fullJoin("posts", "p2", ({ tags, p2 }) => p2.id.eq(tags.postId))
          .crossJoin("tags", "t2")
          .select("name"),
      {
        pg: [
          'SELECT "name" FROM "users" LEFT JOIN "posts" ON ("posts"."userId" = "users"."id") RIGHT JOIN "tags" ON ("tags"."postId" = "posts"."id") FULL JOIN "posts" AS "p2" ON ("p2"."id" = "tags"."postId") CROSS JOIN "tags" AS "t2"',
        ],
        mysql: {
          throws:
            "FULL JOIN (union a LEFT JOIN with a RIGHT JOIN instead) is not supported in mysql",
        },
        sqlite: [
          'SELECT "name" FROM "users" LEFT JOIN "posts" ON ("posts"."userId" = "users"."id") RIGHT JOIN "tags" ON ("tags"."postId" = "posts"."id") FULL JOIN "posts" AS "p2" ON ("p2"."id" = "tags"."postId") CROSS JOIN "tags" AS "t2"',
        ],
        mssql: [
          "SELECT [name] FROM [users] LEFT JOIN [posts] ON ([posts].[userId] = [users].[id]) RIGHT JOIN [tags] ON ([tags].[postId] = [posts].[id]) FULL JOIN [posts] AS [p2] ON ([p2].[id] = [tags].[postId]) CROSS JOIN [tags] AS [t2]",
        ],
      },
    )
  })

  it("self-join with aliases", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .innerJoin("users", "boss", ({ users, boss }) => users.managerId.eq(boss.id))
          .select(({ users, boss }) => ({ name: users.name, bossName: boss.name })),
      {
        pg: [
          'SELECT "users"."name" AS "name", "boss"."name" AS "bossName" FROM "users" INNER JOIN "users" AS "boss" ON ("users"."managerId" = "boss"."id")',
        ],
        mysql: [
          "SELECT `users`.`name` AS `name`, `boss`.`name` AS `bossName` FROM `users` INNER JOIN `users` AS `boss` ON (`users`.`managerId` = `boss`.`id`)",
        ],
        sqlite: [
          'SELECT "users"."name" AS "name", "boss"."name" AS "bossName" FROM "users" INNER JOIN "users" AS "boss" ON ("users"."managerId" = "boss"."id")',
        ],
        mssql: [
          "SELECT [users].[name] AS [name], [boss].[name] AS [bossName] FROM [users] INNER JOIN [users] AS [boss] ON ([users].[managerId] = [boss].[id])",
        ],
      },
    )
  })

  it("from with an alias", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users", "u")
          .select(({ u }) => ({ id: u.id }))
          .where(({ u }) => u.age.gte(21)),
      {
        pg: ['SELECT "id" AS "id" FROM "users" AS "u" WHERE ("age" >= $1)', [21]],
        mysql: ["SELECT `id` AS `id` FROM `users` AS `u` WHERE (`age` >= ?)", [21]],
        sqlite: ['SELECT "id" AS "id" FROM "users" AS "u" WHERE ("age" >= ?)', [21]],
        mssql: ["SELECT [id] AS [id] FROM [users] AS [u] WHERE ([age] >= @p0)", [21]],
      },
    )
  })

  it("group by, having, order by callback", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("posts")
          .select(({ posts }) => ({ userId: posts.userId, total: expr(count()) }))
          .groupBy("userId")
          .having(({ posts }) => expr(count(posts.id)).gt(2))
          .orderBy(({ posts }) => posts.userId.desc()),
      {
        pg: [
          'SELECT "userId" AS "userId", COUNT(*) AS "total" FROM "posts" GROUP BY "userId" HAVING (COUNT("id") > $1) ORDER BY "userId" DESC',
          [2],
        ],
        mysql: [
          "SELECT `userId` AS `userId`, COUNT(*) AS `total` FROM `posts` GROUP BY `userId` HAVING (COUNT(`id`) > ?) ORDER BY `userId` DESC",
          [2],
        ],
        sqlite: [
          'SELECT "userId" AS "userId", COUNT(*) AS "total" FROM "posts" GROUP BY "userId" HAVING (COUNT("id") > ?) ORDER BY "userId" DESC',
          [2],
        ],
        mssql: [
          "SELECT [userId] AS [userId], COUNT(*) AS [total] FROM [posts] GROUP BY [userId] HAVING (COUNT([id]) > @p0) ORDER BY [userId] DESC",
          [2],
        ],
      },
    )
  })

  it("order by an output alias", () => {
    expectSql((q) => q.selectFrom("users").select({ n: count() }).orderBy("n", "DESC", "LAST"), {
      pg: ['SELECT COUNT(*) AS "n" FROM "users" ORDER BY "n" DESC NULLS LAST'],
      mysql: {
        throws:
          "NULLS FIRST/LAST in ORDER BY (use ISNULL(col) as a secondary sort key) is not supported in mysql",
      },
      sqlite: ['SELECT COUNT(*) AS "n" FROM "users" ORDER BY "n" DESC NULLS LAST'],
      mssql: {
        throws:
          "NULLS FIRST/LAST in ORDER BY (use a CASE expression as a secondary sort key) is not supported in mssql",
      },
    })
  })

  it("distinct", () => {
    expectSql((q) => q.selectFrom("users").select("name").distinct(), {
      pg: ['SELECT DISTINCT "name" FROM "users"'],
      mysql: ["SELECT DISTINCT `name` FROM `users`"],
      sqlite: ['SELECT DISTINCT "name" FROM "users"'],
      mssql: ["SELECT DISTINCT [name] FROM [users]"],
    })
  })

  it("distinct on", () => {
    expectSql((q) => q.selectFrom("users").select("name", "age").distinctOn("name"), {
      pg: ['SELECT DISTINCT ON ("name") "name", "age" FROM "users"'],
      mysql: { throws: "DISTINCT ON is not supported in mysql" },
      sqlite: { throws: "DISTINCT ON is not supported in sqlite" },
      mssql: { throws: "DISTINCT ON is not supported in mssql" },
    })
  })

  it("limit and offset", () => {
    expectSql((q) => q.selectFrom("users").select("id").orderBy("id").limit(10).offset(20), {
      pg: ['SELECT "id" FROM "users" ORDER BY "id" ASC LIMIT 10 OFFSET 20'],
      mysql: ["SELECT `id` FROM `users` ORDER BY `id` ASC LIMIT 10 OFFSET 20"],
      sqlite: ['SELECT "id" FROM "users" ORDER BY "id" ASC LIMIT 10 OFFSET 20'],
      mssql: ["SELECT [id] FROM [users] ORDER BY [id] ASC OFFSET 20 ROWS FETCH NEXT 10 ROWS ONLY"],
    })
  })

  it("row locks", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .select("id")
          .lock({ mode: "update", skipLocked: true, of: ["users"] }),
      {
        pg: ['SELECT "id" FROM "users" FOR UPDATE OF "users" SKIP LOCKED'],
        mysql: ["SELECT `id` FROM `users` FOR UPDATE OF `users` SKIP LOCKED"],
        sqlite: { throws: "FOR UPDATE/SHARE is not supported in sqlite" },
        mssql: {
          throws: "FOR UPDATE/SHARE (use WITH (UPDLOCK) hints instead) is not supported in mssql",
        },
      },
    )
  })

  it("named window", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("posts")
          .window("w", ({ posts }) => ({
            partitionBy: [posts.userId],
            orderBy: [posts.views.desc()],
          }))
          .select(({ posts }) => ({
            rn: expr(rowNumber()).over("w"),
            total: expr(sum(posts.views)).over({ partitionBy: [posts.userId] }),
          })),
      {
        pg: [
          'SELECT ROW_NUMBER() OVER "w" AS "rn", SUM("views") OVER (PARTITION BY "userId") AS "total" FROM "posts" WINDOW "w" AS (PARTITION BY "userId" ORDER BY "views" DESC)',
        ],
        mysql: [
          "SELECT ROW_NUMBER() OVER `w` AS `rn`, SUM(`views`) OVER (PARTITION BY `userId`) AS `total` FROM `posts` WINDOW `w` AS (PARTITION BY `userId` ORDER BY `views` DESC)",
        ],
        sqlite: [
          'SELECT ROW_NUMBER() OVER "w" AS "rn", SUM("views") OVER (PARTITION BY "userId") AS "total" FROM "posts" WINDOW "w" AS (PARTITION BY "userId" ORDER BY "views" DESC)',
        ],
        mssql: {
          throws:
            "named WINDOW clause (SQL Server has no `WINDOW name AS (...)` — repeat the spec inline on each OVER(...)) is not supported in mssql",
        },
      },
    )
  })

  it("set operations chain", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .select("id")
          .union(
            q
              .selectFrom("users")
              .select("id")
              .where(({ users }) => users.age.gt(60)),
          )
          .unionAll(q.selectFrom("users").select("id"))
          .except(
            q
              .selectFrom("users")
              .select("id")
              .where(({ users }) => users.active.eq(false)),
          ),
      {
        pg: [
          'SELECT "id" FROM "users" UNION SELECT "id" FROM "users" WHERE ("age" > $1) UNION ALL SELECT "id" FROM "users" EXCEPT SELECT "id" FROM "users" WHERE ("active" = $2)',
          [60, false],
        ],
        mysql: [
          "SELECT `id` FROM `users` UNION SELECT `id` FROM `users` WHERE (`age` > ?) UNION ALL SELECT `id` FROM `users` EXCEPT SELECT `id` FROM `users` WHERE (`active` = ?)",
          [60, false],
        ],
        sqlite: [
          'SELECT "id" FROM "users" UNION SELECT "id" FROM "users" WHERE ("age" > ?) UNION ALL SELECT "id" FROM "users" EXCEPT SELECT "id" FROM "users" WHERE ("active" = ?)',
          [60, false],
        ],
        mssql: [
          "SELECT [id] FROM [users] UNION SELECT [id] FROM [users] WHERE ([age] > @p0) UNION ALL SELECT [id] FROM [users] EXCEPT SELECT [id] FROM [users] WHERE ([active] = @p1)",
          [60, false],
        ],
      },
    )
  })

  it("CTE becomes a joinable source", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .with(
            "busy",
            q
              .selectFrom("posts")
              .select("userId", "views")
              .where(({ posts }) => posts.views.gt(100)),
          )
          .innerJoin("busy", ({ users, busy }) => busy.userId.eq(users.id))
          .select(({ users, busy }) => ({ name: users.name, views: busy.views })),
      {
        pg: [
          'WITH "busy" AS (SELECT "userId", "views" FROM "posts" WHERE ("views" > $1)) SELECT "users"."name" AS "name", "busy"."views" AS "views" FROM "users" INNER JOIN "busy" ON ("busy"."userId" = "users"."id")',
          [100],
        ],
        mysql: [
          "WITH `busy` AS (SELECT `userId`, `views` FROM `posts` WHERE (`views` > ?)) SELECT `users`.`name` AS `name`, `busy`.`views` AS `views` FROM `users` INNER JOIN `busy` ON (`busy`.`userId` = `users`.`id`)",
          [100],
        ],
        sqlite: [
          'WITH "busy" AS (SELECT "userId", "views" FROM "posts" WHERE ("views" > ?)) SELECT "users"."name" AS "name", "busy"."views" AS "views" FROM "users" INNER JOIN "busy" ON ("busy"."userId" = "users"."id")',
          [100],
        ],
        mssql: [
          "WITH [busy] AS (SELECT [userId], [views] FROM [posts] WHERE ([views] > @p0)) SELECT [users].[name] AS [name], [busy].[views] AS [views] FROM [users] INNER JOIN [busy] ON ([busy].[userId] = [users].[id])",
          [100],
        ],
      },
    )
  })

  it("CTE from the root", () => {
    expectSql(
      (q) =>
        q.with("busy", q.selectFrom("posts").select("userId")).selectFrom("busy").select("userId"),
      {
        pg: ['WITH "busy" AS (SELECT "userId" FROM "posts") SELECT "userId" FROM "busy"'],
        mysql: ["WITH `busy` AS (SELECT `userId` FROM `posts`) SELECT `userId` FROM `busy`"],
        sqlite: ['WITH "busy" AS (SELECT "userId" FROM "posts") SELECT "userId" FROM "busy"'],
        mssql: ["WITH [busy] AS (SELECT [userId] FROM [posts]) SELECT [userId] FROM [busy]"],
      },
    )
  })

  it("derived table as the source", () => {
    expectSql(
      (q) =>
        q
          .selectFrom(q.selectFrom("posts").select("userId", "views").as("p"))
          .select("userId")
          .where(({ p }) => p.views.gt(1)),
      {
        pg: [
          'SELECT "userId" FROM (SELECT "userId", "views" FROM "posts") AS "p" WHERE ("views" > $1)',
          [1],
        ],
        mysql: [
          "SELECT `userId` FROM (SELECT `userId`, `views` FROM `posts`) AS `p` WHERE (`views` > ?)",
          [1],
        ],
        sqlite: [
          'SELECT "userId" FROM (SELECT "userId", "views" FROM "posts") AS "p" WHERE ("views" > ?)',
          [1],
        ],
        mssql: [
          "SELECT [userId] FROM (SELECT [userId], [views] FROM [posts]) AS [p] WHERE ([views] > @p0)",
          [1],
        ],
      },
    )
  })

  it("derived table joined", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .innerJoin(q.selectFrom("posts").select("userId", "views").as("p"), ({ users, p }) =>
            p.userId.eq(users.id),
          )
          .select(({ users, p }) => ({ name: users.name, views: p.views })),
      {
        pg: [
          'SELECT "users"."name" AS "name", "p"."views" AS "views" FROM "users" INNER JOIN (SELECT "userId", "views" FROM "posts") AS "p" ON ("p"."userId" = "users"."id")',
        ],
        mysql: [
          "SELECT `users`.`name` AS `name`, `p`.`views` AS `views` FROM `users` INNER JOIN (SELECT `userId`, `views` FROM `posts`) AS `p` ON (`p`.`userId` = `users`.`id`)",
        ],
        sqlite: [
          'SELECT "users"."name" AS "name", "p"."views" AS "views" FROM "users" INNER JOIN (SELECT "userId", "views" FROM "posts") AS "p" ON ("p"."userId" = "users"."id")',
        ],
        mssql: [
          "SELECT [users].[name] AS [name], [p].[views] AS [views] FROM [users] INNER JOIN (SELECT [userId], [views] FROM [posts]) AS [p] ON ([p].[userId] = [users].[id])",
        ],
      },
    )
  })

  it("lateral join sees the outer table", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .innerJoinLateral(
            ({ users }) =>
              q
                .selectFrom("posts")
                .select("title")
                .where(({ posts }) => posts.userId.eq(users.id))
                .limit(1)
                .as("latest"),
            ({ latest }) => latest.title.isNull({ negate: true }),
          )
          .select(({ users, latest }) => ({ name: users.name, title: latest.title })),
      {
        pg: [
          'SELECT "users"."name" AS "name", "latest"."title" AS "title" FROM "users" INNER JOIN LATERAL (SELECT "title" FROM "posts" WHERE ("userId" = "users"."id") LIMIT 1) AS "latest" ON ("latest"."title" IS NOT NULL)',
        ],
        mysql: [
          "SELECT `users`.`name` AS `name`, `latest`.`title` AS `title` FROM `users` INNER JOIN LATERAL (SELECT `title` FROM `posts` WHERE (`userId` = `users`.`id`) LIMIT 1) AS `latest` ON (`latest`.`title` IS NOT NULL)",
        ],
        sqlite: { throws: "LATERAL JOIN is not supported in sqlite" },
        mssql: {
          throws:
            "LATERAL JOIN (use CROSS APPLY / OUTER APPLY via raw SQL) is not supported in mssql",
        },
      },
    )
  })

  it("left lateral and cross lateral", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .leftJoinLateral(
            ({ users }) =>
              q
                .selectFrom("posts")
                .select("title")
                .where(({ posts }) => posts.userId.eq(users.id))
                .as("a"),
            ({ a }) => a.title.isNull(),
          )
          .crossJoinLateral(({ users }) =>
            q
              .selectFrom("tags")
              .select("label")
              .where(({ tags }) => tags.postId.eq(users.id))
              .as("b"),
          )
          .select(({ a, b }) => ({ t: a.title, l: b.label })),
      {
        pg: [
          'SELECT "a"."title" AS "t", "b"."label" AS "l" FROM "users" LEFT JOIN LATERAL (SELECT "title" FROM "posts" WHERE ("userId" = "users"."id")) AS "a" ON ("a"."title" IS NULL) CROSS JOIN LATERAL (SELECT "label" FROM "tags" WHERE ("postId" = "users"."id")) AS "b"',
        ],
        mysql: [
          "SELECT `a`.`title` AS `t`, `b`.`label` AS `l` FROM `users` LEFT JOIN LATERAL (SELECT `title` FROM `posts` WHERE (`userId` = `users`.`id`)) AS `a` ON (`a`.`title` IS NULL) CROSS JOIN LATERAL (SELECT `label` FROM `tags` WHERE (`postId` = `users`.`id`)) AS `b`",
        ],
        sqlite: { throws: "LATERAL JOIN is not supported in sqlite" },
        mssql: {
          throws:
            "LATERAL JOIN (use CROSS APPLY / OUTER APPLY via raw SQL) is not supported in mssql",
        },
      },
    )
  })

  it("exists and not exists correlate to the outer table", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .select("id")
          .where(({ users }) =>
            exists(
              q
                .selectFrom("posts")
                .select("id")
                .where(({ posts }) => posts.userId.eq(users.id)),
            ),
          )
          .where(({ users }) =>
            notExists(
              q
                .selectFrom("tags")
                .select("label")
                .where(({ tags }) => tags.postId.eq(users.id)),
            ),
          ),
      {
        pg: [
          'SELECT "id" FROM "users" WHERE ((EXISTS (SELECT "id" FROM "posts" WHERE ("userId" = "users"."id"))) AND (NOT EXISTS (SELECT "label" FROM "tags" WHERE ("postId" = "users"."id"))))',
        ],
        mysql: [
          "SELECT `id` FROM `users` WHERE ((EXISTS (SELECT `id` FROM `posts` WHERE (`userId` = `users`.`id`))) AND (NOT EXISTS (SELECT `label` FROM `tags` WHERE (`postId` = `users`.`id`))))",
        ],
        sqlite: [
          'SELECT "id" FROM "users" WHERE ((EXISTS (SELECT "id" FROM "posts" WHERE ("userId" = "users"."id"))) AND (NOT EXISTS (SELECT "label" FROM "tags" WHERE ("postId" = "users"."id"))))',
        ],
        mssql: [
          "SELECT [id] FROM [users] WHERE ((EXISTS (SELECT [id] FROM [posts] WHERE ([userId] = [users].[id]))) AND (NOT EXISTS (SELECT [label] FROM [tags] WHERE ([postId] = [users].[id]))))",
        ],
      },
    )
  })

  it("scalar subquery", () => {
    expectSql(
      (q) =>
        q.selectFrom("users").select(({ users }) => ({
          id: users.id,
          posts: scalar(
            q
              .selectFrom("posts")
              .select({ n: count() })
              .where(({ posts }) => posts.userId.eq(users.id)),
          ),
        })),
      {
        pg: [
          'SELECT "id" AS "id", (SELECT COUNT(*) AS "n" FROM "posts" WHERE ("userId" = "users"."id")) AS "posts" FROM "users"',
        ],
        mysql: [
          "SELECT `id` AS `id`, (SELECT COUNT(*) AS `n` FROM `posts` WHERE (`userId` = `users`.`id`)) AS `posts` FROM `users`",
        ],
        sqlite: [
          'SELECT "id" AS "id", (SELECT COUNT(*) AS "n" FROM "posts" WHERE ("userId" = "users"."id")) AS "posts" FROM "users"',
        ],
        mssql: [
          "SELECT [id] AS [id], (SELECT COUNT(*) AS [n] FROM [posts] WHERE ([userId] = [users].[id])) AS [posts] FROM [users]",
        ],
      },
    )
  })

  it("in a subquery", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .select("id")
          .where(({ users }) => users.id.in(q.selectFrom("posts").select("userId"))),
      {
        pg: ['SELECT "id" FROM "users" WHERE ("id" IN (SELECT "userId" FROM "posts"))'],
        mysql: ["SELECT `id` FROM `users` WHERE (`id` IN (SELECT `userId` FROM `posts`))"],
        sqlite: ['SELECT "id" FROM "users" WHERE ("id" IN (SELECT "userId" FROM "posts"))'],
        mssql: ["SELECT [id] FROM [users] WHERE ([id] IN (SELECT [userId] FROM [posts]))"],
      },
    )
  })

  it("predicates", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .select("id")
          .where(({ users }) =>
            and(
              users.age.between(18, 65),
              users.name.like("a%"),
              users.email.isNull(),
              users.id.in([1, 2, null]),
              or(users.active.eq(true), not(users.managerId.neq(3))),
            ),
          ),
      {
        pg: [
          'SELECT "id" FROM "users" WHERE ((((("age" BETWEEN $1 AND $2) AND ("name" LIKE $3)) AND ("email" IS NULL)) AND (("id" IN ($4, $5)) OR ("id" IS NULL))) AND (("active" = $6) OR (NOT ("managerId" != $7))))',
          [18, 65, "a%", 1, 2, true, 3],
        ],
        mysql: [
          "SELECT `id` FROM `users` WHERE (((((`age` BETWEEN ? AND ?) AND (`name` LIKE ?)) AND (`email` IS NULL)) AND ((`id` IN (?, ?)) OR (`id` IS NULL))) AND ((`active` = ?) OR (NOT (`managerId` != ?))))",
          [18, 65, "a%", 1, 2, true, 3],
        ],
        sqlite: [
          'SELECT "id" FROM "users" WHERE ((((("age" BETWEEN ? AND ?) AND ("name" LIKE ?)) AND ("email" IS NULL)) AND (("id" IN (?, ?)) OR ("id" IS NULL))) AND (("active" = ?) OR (NOT ("managerId" != ?))))',
          [18, 65, "a%", 1, 2, true, 3],
        ],
        mssql: [
          "SELECT [id] FROM [users] WHERE ((((([age] BETWEEN @p0 AND @p1) AND ([name] LIKE @p2)) AND ([email] IS NULL)) AND (([id] IN (@p3, @p4)) OR ([id] IS NULL))) AND (([active] = @p5) OR (NOT ([managerId] != @p6))))",
          [18, 65, "a%", 1, 2, true, 3],
        ],
      },
    )
  })

  it("arithmetic, cast and json", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .select(({ users }) => ({
            next: users.age.add(1).mul(2),
            text: users.id.cast<string>("text"),
            name: users.email.text("name"),
          }))
          .where(({ users }) => users.age.sub(1).gt(users.id)),
      {
        pg: [
          'SELECT (("age" + $1) * $2) AS "next", CAST("id" AS text) AS "text", "email"->>\'name\' AS "name" FROM "users" WHERE (("age" - $3) > "id")',
          [1, 2, 1],
        ],
        mysql: [
          "SELECT ((`age` + ?) * ?) AS `next`, CAST(`id` AS text) AS `text`, `email`->>'$.name' AS `name` FROM `users` WHERE ((`age` - ?) > `id`)",
          [1, 2, 1],
        ],
        sqlite: [
          'SELECT (("age" + ?) * ?) AS "next", CAST("id" AS text) AS "text", "email"->>\'$.name\' AS "name" FROM "users" WHERE (("age" - ?) > "id")',
          [1, 2, 1],
        ],
        mssql: {
          throws:
            "JSON path operators (->, ->>, #>, #>>) — use JSON_VALUE(expr, '$.path') for scalars or JSON_QUERY(expr, '$.path') for objects/arrays via sql`…` is not supported in mssql",
        },
      },
    )
  })

  it("nullability differs only: comparing with a nullable expression", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .select("id")
          .where(({ users }) => users.managerId.eq(5))
          .where(({ users }) => users.id.eq(users.managerId)),
      {
        pg: ['SELECT "id" FROM "users" WHERE (("managerId" = $1) AND ("id" = "managerId"))', [5]],
        mysql: ["SELECT `id` FROM `users` WHERE ((`managerId` = ?) AND (`id` = `managerId`))", [5]],
        sqlite: [
          'SELECT "id" FROM "users" WHERE (("managerId" = ?) AND ("id" = "managerId"))',
          [5],
        ],
        mssql: [
          "SELECT [id] FROM [users] WHERE (([managerId] = @p0) AND ([id] = [managerId]))",
          [5],
        ],
      },
    )
  })

  it("distinctFrom and isJson", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .select("id")
          .where(({ users }) => users.email.distinctFrom("x"))
          .where(({ users }) => users.email.isJson({ kind: "object" })),
      {
        pg: [
          'SELECT "id" FROM "users" WHERE (("email" IS DISTINCT FROM $1) AND ("email" IS JSON OBJECT))',
          ["x"],
        ],
        mysql: [
          "SELECT `id` FROM `users` WHERE ((NOT (`email` <=> ?)) AND (`email` IS JSON OBJECT))",
          ["x"],
        ],
        sqlite: { throws: "IS JSON predicate is not supported in sqlite" },
        mssql: {
          throws:
            "IS DISTINCT FROM (MSSQL pre-2022 has no equivalent — use CASE WHEN with IS NULL guards) is not supported in mssql",
        },
      },
    )
  })

  it("clear methods", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("users")
          .select("id")
          .where(({ users }) => users.id.eq(1))
          .orderBy("id")
          .limit(1)
          .offset(1)
          .clearWhere()
          .clearOrderBy()
          .clearLimit()
          .clearOffset(),
      {
        pg: ['SELECT "id" FROM "users"'],
        mysql: ["SELECT `id` FROM `users`"],
        sqlite: ['SELECT "id" FROM "users"'],
        mssql: ["SELECT [id] FROM [users]"],
      },
    )
  })

  it("filter on an aggregate", () => {
    expectSql((q) => q.selectFrom("users").select({ n: expr(count()).filter(and(val(true))) }), {
      pg: ['SELECT COUNT(*) FILTER (WHERE $1) AS "n" FROM "users"', [true]],
      mysql: {
        throws:
          "FILTER (WHERE ...) aggregate clause (rewrite as COUNT(CASE WHEN ... THEN 1 END) or SUM(CASE ...)) is not supported in mysql",
      },
      sqlite: ['SELECT COUNT(*) FILTER (WHERE ?) AS "n" FROM "users"', [true]],
      mssql: {
        throws:
          "FILTER (WHERE ...) aggregate clause (rewrite as COUNT(CASE WHEN ... THEN 1 END) or SUM(CASE ...)) is not supported in mssql",
      },
    })
  })
})

describe("plugins run on these nodes", () => {
  const q = makeRoot(dialects.pg, [
    multiTenant({ tables: ["users", "posts"], column: "tenantId", tenantId: 7 }),
    softDelete({ tables: ["users"], column: "deletedAt" }),
  ])

  it("scopes a single table", () => {
    expect(q.selectFrom("users").select("id").toSQL()).toEqual({
      sql: 'SELECT "id" FROM "users" WHERE (("tenantId" = $1) AND ("deletedAt" IS NULL))',
      params: [7],
    })
  })

  it("scopes every table of a join and qualifies the filters", () => {
    expect(
      q
        .selectFrom("users")
        .innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
        .select(({ users, posts }) => ({ id: users.id, t: posts.title }))
        .toSQL(),
    ).toEqual({
      sql: 'SELECT "users"."id" AS "id", "posts"."title" AS "t" FROM "users" INNER JOIN "posts" ON (("posts"."userId" = "users"."id") AND ("posts"."tenantId" = $1)) WHERE (("users"."tenantId" = $2) AND ("users"."deletedAt" IS NULL))',
      params: [7, 7],
    })
  })

  it("honours includeDeleted() and onlyDeleted()", () => {
    expect(q.selectFrom("users").select("id").includeDeleted().toSQL().sql).toBe(
      'SELECT "id" FROM "users" WHERE ("tenantId" = $1)',
    )
    expect(q.selectFrom("users").select("id").onlyDeleted().toSQL().sql).toBe(
      'SELECT "id" FROM "users" WHERE (("tenantId" = $1) AND ("deletedAt" IS NOT NULL))',
    )
  })

  it("scopes a correlated subquery and keeps the correlation qualified", () => {
    expect(
      q
        .selectFrom("users")
        .select("id")
        .where(({ users }) =>
          exists(
            q
              .selectFrom("posts")
              .select("id")
              .where(({ posts }) => posts.userId.eq(users.id)),
          ),
        )
        .toSQL(),
    ).toEqual({
      sql: 'SELECT "id" FROM "users" WHERE (((EXISTS (SELECT "id" FROM "posts" WHERE (("userId" = "users"."id") AND ("tenantId" = $1)))) AND ("tenantId" = $2)) AND ("deletedAt" IS NULL))',
      params: [7, 7],
    })
  })

  it("crossTenant() marks the node", () => {
    expect(q.selectFrom("users").select("id").crossTenant({ reason: "test" }).build().flags).toBe(
      QueryFlags.CrossTenantOptOut,
    )
  })
})

describe("immutability", () => {
  const q = roots.pg

  it("never changes a builder a step was taken from", () => {
    const base = q.selectFrom("users").select("id")
    const filtered = base.where(({ users }) => users.id.eq(1))
    expect(base.toSQL().sql).toBe('SELECT "id" FROM "users"')
    expect(filtered.toSQL().sql).toBe('SELECT "id" FROM "users" WHERE ("id" = $1)')
  })

  it("branches from one base independently", () => {
    const base = q.selectFrom("users").select("id")
    const a = base.limit(1)
    const b = base.innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
    expect(a.toSQL().sql).toBe('SELECT "id" FROM "users" LIMIT 1')
    expect(b.toSQL().sql).toBe(
      'SELECT "id" FROM "users" INNER JOIN "posts" ON ("posts"."userId" = "users"."id")',
    )
    expect(base.toSQL().sql).toBe('SELECT "id" FROM "users"')
  })

  it("builds once and hands out a deeply frozen node", () => {
    const query = q
      .selectFrom("users")
      .innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
      .select(({ users }) => ({ id: users.id }))
      .where(({ users }) => and(users.age.gt(1), users.name.like("a%")))
    const node = query.build()
    expect(query.build()).toBe(node)
    expect(Object.isFrozen(node)).toBe(true)
    expect(Object.isFrozen(node.columns)).toBe(true)
    expect(Object.isFrozen(node.joins[0])).toBe(true)
    expect(Object.isFrozen(node.where)).toBe(true)
  })

  it("does not freeze the values bound as parameters", () => {
    const value = ["a", "b"]
    const node = q
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.name.eq(value as never))
      .build()
    expect(Object.isFrozen(value)).toBe(false)
    expect(node.where).toBeDefined()
  })

  it("unqualifies a single table without touching the nodes it shares", () => {
    const shared = q.selectFrom("users").select("id")
    const joined = shared.innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
    shared.where(({ users }) => users.id.eq(1)).build()
    joined.where(({ users }) => users.id.eq(1)).build()
    expect(shared.where(({ users }) => users.id.eq(1)).toSQL().sql).toBe(
      'SELECT "id" FROM "users" WHERE ("id" = $1)',
    )
    expect(joined.where(({ users }) => users.id.eq(1)).toSQL().sql).toContain(
      'WHERE ("users"."id" = $1)',
    )
  })
})

describe("runtime guards", () => {
  const q = roots.pg

  it("throws when a where callback forgets to return", () => {
    expect(() =>
      q.selectFrom("users").where((({ users }: { users: { id: { eq(v: number): unknown } } }) => {
        users.id.eq(1)
      }) as never),
    ).toThrow(/return/)
  })

  it("throws on a comparison with null and points at isNull()", () => {
    expect(() => q.selectFrom("users").where(({ users }) => users.email.eq(null as never))).toThrow(
      /isNull\(\)/,
    )
  })

  it("throws on an alias that is not in scope", () => {
    expect(() =>
      q.selectFrom("users").where((({ posts }: { posts: { id: unknown } }) => posts.id) as never),
    ).toThrow(/"posts" is not a table in scope/)
  })

  it("throws when a table is joined twice without an alias", () => {
    expect(() =>
      q.selectFrom("users").innerJoin("users" as never, (() => val(true)) as never),
    ).toThrow(/already in this query/)
  })

  it("throws on skipLocked together with noWait", () => {
    expect(() =>
      q.selectFrom("users").lock({ mode: "update", skipLocked: true, noWait: true }),
    ).toThrow(/both/)
  })

  it("throws on select() with nothing", () => {
    expect(() => (q.selectFrom("users").select as () => unknown)()).toThrow(/at least one/)
  })

  it("throws when a select callback returns something that is not an expression", () => {
    expect(() => q.selectFrom("users").select((() => ({ a: 1 })) as never)).toThrow(
      /not an expression/,
    )
  })

  it("many() without an executor says what is missing", async () => {
    await expect(q.selectFrom("users").select("id").many()).rejects.toThrow(/executor/)
  })

  it("filter() and over() need a function call", () => {
    expect(() => expr(val(1)).filter(val(true))).toThrow(/function call/)
    expect(() => expr(val(1)).over("w")).toThrow(/function call/)
  })
})

describe("odds and ends", () => {
  const q = roots.pg

  it("accepts a plain boolean expression instead of a callback", () => {
    expect(q.selectFrom("users").select("id").where(val(true)).toSQL().sql).toContain("WHERE")
  })

  it("explain() wraps the statement", () => {
    expect(q.selectFrom("users").select("id").explain().toSQL().sql).toBe(
      'EXPLAIN SELECT "id" FROM "users"',
    )
  })

  it("toCompiled() fills placeholders", async () => {
    const { placeholder } = await import("../../src/builder/compiled.ts")
    const find = q
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.id.eq(placeholder("id")))
      .toCompiled<{ id: number }>()
    expect(find({ id: 9 })).toEqual({
      sql: 'SELECT "id" FROM "users" WHERE ("id" = $1)',
      params: [9],
    })
  })

  it("clears the select list", () => {
    expect(q.selectFrom("users").select("id").clearSelect().selectAll().toSQL().sql).toBe(
      'SELECT * FROM "users"',
    )
  })

  it("$call hands the builder to a function", () => {
    const paged = <B extends { limit(n: number): B }>(b: B) => b.limit(5)
    expect(q.selectFrom("users").select("id").$call(paged).toSQL().sql).toBe(
      'SELECT "id" FROM "users" LIMIT 5',
    )
  })

  it("forSystemTime() sets the temporal clause on the source table", () => {
    const node = q.selectFrom("users").select("id").forSystemTime({ kind: "all" }).build()
    expect(node.from).toMatchObject({ temporal: { kind: "all" } })
  })

  it("val() binds a parameter and not() negates", () => {
    expect(
      q
        .selectFrom("users")
        .select("id")
        .where(() => not(val(true).eq(true)))
        .toSQL(),
    ).toEqual({ sql: 'SELECT "id" FROM "users" WHERE (NOT ($1 = $2))', params: [true, true] })
  })

  it("sum and ranking functions lift into the class", () => {
    expect(
      q
        .selectFrom("posts")
        .select(({ posts }) => ({ s: expr(sum(posts.views)).filter(posts.views.gt(0)) }))
        .toSQL().sql,
    ).toBe('SELECT SUM("views") FILTER (WHERE ("views" > $1)) AS "s" FROM "posts"')
    expect(rowNumber().node.type).toBe("function_call")
    expect(count().node.type).toBe("function_call")
    expect(or().node).toEqual({ type: "literal", value: false })
  })
})
