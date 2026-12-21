import { describe, expect, it } from "vitest"

import { scalar } from "../../src/query/expression.ts"
import { sql } from "../../src/query/sql.ts"
import { all, mariadb, mssql, mysql, pg, sqlite } from "./template-fixture.ts"

const byId = (db: typeof pg, id: number) =>
  db
    .selectFrom("users")
    .select("id")
    .where(({ users }) => users.id.eq(id))
const lines = (...l: string[]) => l.join("\n")

const report = (db: typeof pg) =>
  db
    .with(
      "a",
      db
        .selectFrom("users")
        .select("id", "name")
        .where(({ users }) => users.age.gt(1)),
    )
    .selectFrom("a")
    .innerJoin("posts", ({ a, posts }) => posts.userId.eq(a.id))
    .select(({ a }) => ({ id: a.id, n: scalar(db.selectFrom("posts").select("id").limit(1)) }))
    .where(({ a }) => a.name.eq("two\nlines  FROM x"))
    .orderBy("title")
    .limit(10)
    .offset(5)

describe("toSQL({ pretty: true })", () => {
  it("starts a line for each clause and indents nested selects", () => {
    expect(report(pg).toSQL({ pretty: true }).sql).toBe(
      lines(
        'WITH "a" AS (',
        '  SELECT "id", "name"',
        '  FROM "users"',
        '  WHERE ("age" > $1)',
        ")",
        'SELECT "a"."id" AS "id", (',
        '  SELECT "id"',
        '  FROM "posts"',
        "  LIMIT $2",
        ') AS "n"',
        'FROM "a"',
        'INNER JOIN "posts" ON ("posts"."userId" = "a"."id")',
        'WHERE ("a"."name" = $3)',
        'ORDER BY "title" ASC',
        "LIMIT $4",
        "OFFSET $5",
      ),
    )
  })

  it("puts a set operator on its own line", () => {
    expect(byId(pg, 1).union(byId(pg, 2)).toSQL({ pretty: true }).sql).toBe(
      lines(
        'SELECT "id"',
        'FROM "users"',
        'WHERE ("id" = $1)',
        "UNION",
        'SELECT "id"',
        'FROM "users"',
        'WHERE ("id" = $2)',
      ),
    )
  })

  it("lays out the writes", () => {
    expect(
      pg
        .insertInto("posts")
        .values({ userId: 1, title: "a" })
        .returning("id")
        .toSQL({ pretty: true }).sql,
    ).toBe(lines('INSERT INTO "posts" ("userId", "title")', "VALUES ($1, $2)", 'RETURNING "id"'))
    expect(
      mssql
        .insertInto("posts")
        .values({ userId: 1, title: "a" })
        .returning("id")
        .toSQL({ pretty: true }).sql,
    ).toBe(
      lines("INSERT INTO [posts] ([userId], [title])", "OUTPUT INSERTED.[id]", "VALUES (@p0, @p1)"),
    )
    expect(
      mysql
        .update("users")
        .set({ age: 1 })
        .where(({ users }) => users.id.eq(1))
        .toSQL({ pretty: true }).sql,
    ).toBe(lines("UPDATE `users`", "SET `age` = ?", "WHERE (`id` = ?)"))
    expect(
      sqlite
        .deleteFrom("users")
        .where(({ users }) => users.id.eq(1))
        .toSQL({ pretty: true }).sql,
    ).toBe(lines('DELETE FROM "users"', 'WHERE ("id" = ?)'))
    expect(
      byId(mariadb as never, 1)
        .explain()
        .toSQL({ pretty: true }).sql,
    ).toBe(lines("EXPLAIN", "SELECT `id`", "FROM `users`", "WHERE (`id` = ?)"))
  })

  it("lays out MERGE", () => {
    const q = pg
      .mergeInto("users")
      .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
      .whenMatched()
      .update({ age: 1 })
      .toSQL({ pretty: true })
    expect(q.sql).toBe(
      lines(
        'MERGE INTO "users"',
        'USING "posts" AS "posts"',
        'ON ("posts"."userId" = "users"."id")',
        'WHEN MATCHED THEN UPDATE SET "age" = $1',
      ),
    )
  })

  it("changes whitespace only, the same way each time, with the same parameters", () => {
    const flat = (s: string) =>
      s.replaceAll(/\s+/g, " ").replaceAll("( ", "(").replaceAll(" )", ")")
    for (const db of Object.values(all) as (typeof pg)[]) {
      for (const q of [report(db), byId(db, 1).union(byId(db, 2)).unionAll(byId(db, 3))]) {
        const pretty = q.toSQL({ pretty: true })
        expect(flat(pretty.sql)).toBe(flat(q.toSQL().sql))
        expect(pretty.params).toEqual(q.toSQL().params)
        expect(q.toSQL({ pretty: true })).toEqual(pretty)
      }
    }
  })

  it("lays out the SQL that stands in for DISTINCT ON, a lateral join and a row lock", () => {
    const flat = (s: string) =>
      s.replaceAll(/\s+/g, " ").replaceAll("( ", "(").replaceAll(" )", ")")
    const latest = (db: typeof pg) =>
      db
        .selectFrom("posts")
        .select("id", "title")
        .where(({ posts }) => posts.id.eq(7))
        .distinctOn("userId")
        .orderBy("userId")
    for (const db of Object.values(all) as (typeof pg)[]) {
      const pretty = latest(db).toSQL({ pretty: true })
      expect(pretty.sql).toContain("\n")
      expect(flat(pretty.sql)).toBe(flat(latest(db).toSQL().sql))
      expect(pretty.params).toEqual([7])
      expect(latest(db).toDebugSQL()).toMatch(/WHERE \(.id. = 7\)/)
    }
    const lateral = mssql
      .selectFrom("users")
      .innerJoinLateral(({ users }) =>
        mssql
          .selectFrom("posts")
          .select("title")
          .where(({ posts }) => posts.userId.eq(users.id))
          .as("p"),
      )
      .select("name")
      .toSQL({ pretty: true })
    expect(lateral.sql).toBe(
      lines(
        "SELECT [name]",
        "FROM [users]",
        "CROSS APPLY (",
        "  SELECT [title]",
        "  FROM [posts]",
        "  WHERE ([userId] = [users].[id])",
        ") AS [p]",
      ),
    )
    const locked = mssql
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.id.eq(1))
      .lock({ mode: "update" })
    expect(locked.toSQL({ pretty: true }).sql).toBe(
      lines("SELECT [id]", "FROM [users] WITH (UPDLOCK, ROWLOCK)", "WHERE ([id] = @p0)"),
    )
    expect(locked.toDebugSQL()).toBe(
      "SELECT [id] FROM [users] WITH (UPDLOCK, ROWLOCK) WHERE ([id] = 1)",
    )
  })

  it("lays out the SQL that stands in for a limited write, a joined delete and an upsert", () => {
    const first = (db: typeof pg) =>
      db
        .deleteFrom("users")
        .where(({ users }) => users.age.gt(1))
        .orderBy("age")
        .limit(2)
    expect(first(pg).toSQL({ pretty: true })).toMatchObject({
      sql: lines(
        'WITH "sumak_rows" AS MATERIALIZED (',
        '  SELECT "id"',
        '  FROM "users"',
        '  WHERE ("age" > $1)',
        '  ORDER BY "age" ASC',
        "  LIMIT $2",
        "  FOR UPDATE",
        ")",
        'DELETE FROM "users"',
        'WHERE ("id") IN (SELECT "id" FROM "sumak_rows")',
      ),
      params: [1, 2],
    })
    expect(first(mssql as never).toSQL({ pretty: true }).sql).toBe(
      lines(
        "WITH [sumak_rows] AS (",
        "  SELECT TOP (@p0) *",
        "  FROM [users]",
        "  WHERE ([age] > @p1)",
        "  ORDER BY [age] ASC",
        ")",
        "DELETE FROM [sumak_rows]",
      ),
    )
    const joined = sqlite
      .deleteFrom("users")
      .using("posts")
      .where(({ users, posts }) => posts.userId.eq(users.id))
    expect(joined.toSQL({ pretty: true }).sql).toBe(
      lines(
        'DELETE FROM "users"',
        "WHERE EXISTS (",
        "  SELECT 1",
        '  FROM "posts"',
        '  WHERE ("posts"."userId" = "users"."id")',
        ")",
      ),
    )
    const upsert = mssql
      .insertInto("posts")
      .values({ id: 1, userId: 2, title: "a" })
      .onConflict(["id"])
      .doUpdate(({ excluded }) => ({ title: excluded.title }))
    expect(upsert.toSQL({ pretty: true }).sql).toBe(
      lines(
        "MERGE INTO [posts] WITH (HOLDLOCK)",
        "USING (VALUES (@p0, @p1, @p2)) AS [src] ([id], [userId], [title])",
        "ON ([posts].[id] = [src].[id])",
        "WHEN MATCHED THEN UPDATE SET [title] = [src].[title]",
        "WHEN NOT MATCHED THEN INSERT ([id], [userId], [title]) VALUES ([src].[id], [src].[userId], [src].[title]);",
      ),
    )
    expect(upsert.toDebugSQL()).toContain("USING (VALUES (1, 2, N'a')) AS [src]")
  })

  it("lays out WITH TIES in its native and its ranked form", () => {
    const top = (db: typeof pg) =>
      db
        .selectFrom("users")
        .select("id")
        .orderBy(({ users }) => users.age.desc())
        .limit(2, { withTies: true })
        .toSQL({ pretty: true }).sql
    expect(top(pg)).toBe(
      lines('SELECT "id"', 'FROM "users"', 'ORDER BY "age" DESC', "FETCH FIRST $1 ROWS WITH TIES"),
    )
    expect(top(mssql as never)).toBe(
      lines("SELECT TOP (@p0) WITH TIES [id]", "FROM [users]", "ORDER BY [age] DESC"),
    )
    expect(top(mysql as never)).toBe(
      lines(
        "SELECT `id`",
        "FROM (",
        "  SELECT `id`, RANK() OVER (ORDER BY `age` DESC) AS `sumak_rank`",
        "  FROM `users`",
        ") AS `sumak_d`",
        "WHERE (`sumak_rank` <= ?)",
        "ORDER BY `sumak_rank` ASC",
      ),
    )
  })

  it("does not split names or the text of a template", () => {
    const q = pg
      .selectFrom("users")
      .select(() => ({ "a FROM b": sql`'x  WHERE y'` }))
      .toSQL({ pretty: true })
    expect(q.sql).toBe(lines("SELECT 'x  WHERE y' AS \"a FROM b\"", 'FROM "users"'))
  })

  it("is off by default", () => {
    expect(byId(pg, 1).toSQL().sql).not.toContain("\n")
    expect(byId(pg, 1).toSQL({}).sql).not.toContain("\n")
  })
})
