import { describe, expect, it } from "vitest"

import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { expr, and, exists, column } from "../../src/query/expression.ts"
import { sql } from "../../src/query/sql.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { expectWrite, roots } from "./write-fixture.ts"

describe("UPDATE SQL on every dialect", () => {
  it("sets columns of a filtered row", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .set({ name: "Bea", age: 31 })
          .where(({ users }) => users.id.eq(1)),
      {
        pg: ['UPDATE "users" SET "name" = $1, "age" = $2 WHERE ("id" = $3)', ["Bea", 31, 1]],
        mysql: ["UPDATE `users` SET `name` = ?, `age` = ? WHERE (`id` = ?)", ["Bea", 31, 1]],
        sqlite: ['UPDATE "users" SET "name" = ?, "age" = ? WHERE ("id" = ?)', ["Bea", 31, 1]],
        mssql: ["UPDATE [users] SET [name] = @p0, [age] = @p1 WHERE ([id] = @p2)", ["Bea", 31, 1]],
      },
    )
  })

  it("set takes a callback over the tables", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .set(({ users }) => ({ age: users.age.add(1) }))
          .where(({ users }) => users.id.eq(1)),
      {
        pg: ['UPDATE "users" SET "age" = ("age" + $1) WHERE ("id" = $2)', [1, 1]],
        mysql: ["UPDATE `users` SET `age` = (`age` + ?) WHERE (`id` = ?)", [1, 1]],
        sqlite: ['UPDATE "users" SET "age" = ("age" + ?) WHERE ("id" = ?)', [1, 1]],
        mssql: ["UPDATE [users] SET [age] = ([age] + @p0) WHERE ([id] = @p1)", [1, 1]],
      },
    )
  })

  it("set takes expressions next to values", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .set({ name: "Bea", updated_at: expr(sql`CURRENT_TIMESTAMP`) })
          .where(({ users }) => users.id.eq(1)),
      {
        pg: [
          'UPDATE "users" SET "name" = $1, "updated_at" = CURRENT_TIMESTAMP WHERE ("id" = $2)',
          ["Bea", 1],
        ],
        mysql: [
          "UPDATE `users` SET `name` = ?, `updated_at` = CURRENT_TIMESTAMP WHERE (`id` = ?)",
          ["Bea", 1],
        ],
        sqlite: [
          'UPDATE "users" SET "name" = ?, "updated_at" = CURRENT_TIMESTAMP WHERE ("id" = ?)',
          ["Bea", 1],
        ],
        mssql: [
          "UPDATE [users] SET [name] = @p0, [updated_at] = CURRENT_TIMESTAMP WHERE ([id] = @p1)",
          ["Bea", 1],
        ],
      },
    )
  })

  it("set twice keeps both and the last value of a column", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .set({ name: "Bea", age: 1 })
          .set({ age: 2 })
          .where(({ users }) => users.id.eq(1)),
      {
        pg: ['UPDATE "users" SET "name" = $1, "age" = $2 WHERE ("id" = $3)', ["Bea", 2, 1]],
        mysql: ["UPDATE `users` SET `name` = ?, `age` = ? WHERE (`id` = ?)", ["Bea", 2, 1]],
        sqlite: ['UPDATE "users" SET "name" = ?, "age" = ? WHERE ("id" = ?)', ["Bea", 2, 1]],
        mssql: ["UPDATE [users] SET [name] = @p0, [age] = @p1 WHERE ([id] = @p2)", ["Bea", 2, 1]],
      },
    )
  })

  it("undefined values are skipped", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .set({ name: "Bea", age: undefined })
          .where(({ users }) => users.id.eq(1)),
      {
        pg: ['UPDATE "users" SET "name" = $1 WHERE ("id" = $2)', ["Bea", 1]],
        mysql: ["UPDATE `users` SET `name` = ? WHERE (`id` = ?)", ["Bea", 1]],
        sqlite: ['UPDATE "users" SET "name" = ? WHERE ("id" = ?)', ["Bea", 1]],
        mssql: ["UPDATE [users] SET [name] = @p0 WHERE ([id] = @p1)", ["Bea", 1]],
      },
    )
  })

  it("set without a column throws", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .set({})
          .where(({ users }) => users.id.eq(1)),
      {
        pg: { throws: ".set() needs at least one column: an empty object would produce invali" },
        mysql: { throws: ".set() needs at least one column: an empty object would produce invali" },
        sqlite: {
          throws: ".set() needs at least one column: an empty object would produce invali",
        },
        mssql: { throws: ".set() needs at least one column: an empty object would produce invali" },
      },
    )
  })

  it("no set throws", () => {
    expectWrite((w) => w.update("users").where(({ users }) => users.id.eq(1)), {
      pg: { throws: "The UPDATE sets no column: call .set({ ... })." },
      mysql: { throws: "The UPDATE sets no column: call .set({ ... })." },
      sqlite: { throws: "The UPDATE sets no column: call .set({ ... })." },
      mssql: { throws: "The UPDATE sets no column: call .set({ ... })." },
    })
  })

  it("where twice ANDs", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .set({ name: "Bea" })
          .where(({ users }) => users.id.eq(1))
          .where(({ users }) => users.age.gt(18)),
      {
        pg: ['UPDATE "users" SET "name" = $1 WHERE (("id" = $2) AND ("age" > $3))', ["Bea", 1, 18]],
        mysql: ["UPDATE `users` SET `name` = ? WHERE ((`id` = ?) AND (`age` > ?))", ["Bea", 1, 18]],
        sqlite: [
          'UPDATE "users" SET "name" = ? WHERE (("id" = ?) AND ("age" > ?))',
          ["Bea", 1, 18],
        ],
        mssql: [
          "UPDATE [users] SET [name] = @p0 WHERE (([id] = @p1) AND ([age] > @p2))",
          ["Bea", 1, 18],
        ],
      },
    )
  })

  it("where takes an expression", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .set({ name: "Bea" })
          .where(and(column("id").eq(1), column("age").gt(18))),
      {
        pg: ['UPDATE "users" SET "name" = $1 WHERE (("id" = $2) AND ("age" > $3))', ["Bea", 1, 18]],
        mysql: ["UPDATE `users` SET `name` = ? WHERE ((`id` = ?) AND (`age` > ?))", ["Bea", 1, 18]],
        sqlite: [
          'UPDATE "users" SET "name" = ? WHERE (("id" = ?) AND ("age" > ?))',
          ["Bea", 1, 18],
        ],
        mssql: [
          "UPDATE [users] SET [name] = @p0 WHERE (([id] = @p1) AND ([age] > @p2))",
          ["Bea", 1, 18],
        ],
      },
    )
  })

  it("without where it throws", () => {
    expectWrite((w) => w.update("users").set({ name: "Bea" }), {
      pg: {
        throws: 'UPDATE "users" has no WHERE after compilation; call .allRows() to write every row',
      },
      mysql: {
        throws: "UPDATE `users` has no WHERE after compilation; call .allRows() to write every row",
      },
      sqlite: {
        throws: 'UPDATE "users" has no WHERE after compilation; call .allRows() to write every row',
      },
      mssql: {
        throws: "UPDATE [users] has no WHERE after compilation; call .allRows() to write every row",
      },
    })
  })

  it("allRows opts in", () => {
    expectWrite((w) => w.update("users").set({ active: false }).allRows(), {
      pg: ['UPDATE "users" SET "active" = $1', [false]],
      mysql: ["UPDATE `users` SET `active` = ?", [false]],
      sqlite: ['UPDATE "users" SET "active" = ?', [0]],
      mssql: ["UPDATE [users] SET [active] = @p0", [false]],
    })
  })

  it("from joins another table", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .from("posts", "p")
          .set(({ p }) => ({ name: p.title }))
          .where(({ users, p }) => p.user_id.eq(users.id)),
      {
        pg: [
          'UPDATE "users" SET "name" = "p"."title" FROM "posts" AS "p" WHERE ("p"."user_id" = "users"."id")',
        ],
        mysql: [
          "UPDATE `users` CROSS JOIN `posts` AS `p` SET `users`.`name` = `p`.`title` WHERE (`p`.`user_id` = `users`.`id`)",
        ],
        sqlite: [
          'UPDATE "users" SET "name" = "p"."title" FROM "posts" AS "p" WHERE ("p"."user_id" = "users"."id")',
        ],
        mssql: [
          "UPDATE [users] SET [name] = [p].[title] FROM [posts] AS [p] WHERE ([p].[user_id] = [users].[id])",
        ],
      },
    )
  })

  it("from keeps the table name when there is no alias", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .from("posts")
          .set(({ posts }) => ({ name: posts.title }))
          .where(({ users, posts }) => posts.user_id.eq(users.id)),
      {
        pg: [
          'UPDATE "users" SET "name" = "posts"."title" FROM "posts" WHERE ("posts"."user_id" = "users"."id")',
        ],
        mysql: [
          "UPDATE `users` CROSS JOIN `posts` SET `users`.`name` = `posts`.`title` WHERE (`posts`.`user_id` = `users`.`id`)",
        ],
        sqlite: [
          'UPDATE "users" SET "name" = "posts"."title" FROM "posts" WHERE ("posts"."user_id" = "users"."id")',
        ],
        mssql: [
          "UPDATE [users] SET [name] = [posts].[title] FROM [posts] WHERE ([posts].[user_id] = [users].[id])",
        ],
      },
    )
  })

  it("from then innerJoin", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .from("posts", "p")
          .innerJoin("staging", "s", ({ p, s }) => s.name.eq(p.title))
          .set(({ s }) => ({ name: s.name }))
          .where(({ users, p }) => p.user_id.eq(users.id)),
      {
        pg: [
          'UPDATE "users" SET "name" = "s"."name" FROM "posts" AS "p" INNER JOIN "staging" AS "s" ON ("s"."name" = "p"."title") WHERE ("p"."user_id" = "users"."id")',
        ],
        mysql: [
          "UPDATE `users` CROSS JOIN `posts` AS `p` INNER JOIN `staging` AS `s` ON (`s`.`name` = `p`.`title`) SET `users`.`name` = `s`.`name` WHERE (`p`.`user_id` = `users`.`id`)",
        ],
        sqlite: [
          'UPDATE "users" SET "name" = "s"."name" FROM "posts" AS "p" INNER JOIN "staging" AS "s" ON ("s"."name" = "p"."title") WHERE ("p"."user_id" = "users"."id")',
        ],
        mssql: [
          "UPDATE [users] SET [name] = [s].[name] FROM [posts] AS [p] INNER JOIN [staging] AS [s] ON ([s].[name] = [p].[title]) WHERE ([p].[user_id] = [users].[id])",
        ],
      },
    )
  })

  it("innerJoin without from", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .innerJoin("posts", "p", ({ users, p }) => p.user_id.eq(users.id))
          .set(({ p }) => ({ name: p.title }))
          .where(({ p }) => p.views.gt(10)),
      {
        pg: { throws: "UPDATE ... JOIN on pg needs .from(table) first." },
        mysql: [
          "UPDATE `users` INNER JOIN `posts` AS `p` ON (`p`.`user_id` = `users`.`id`) SET `users`.`name` = `p`.`title` WHERE (`p`.`views` > ?)",
          [10],
        ],
        sqlite: { throws: "UPDATE ... JOIN on sqlite needs .from(table) first." },
        mssql: { throws: "UPDATE ... JOIN on mssql needs .from(table) first." },
      },
    )
  })

  it("leftJoin without from", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .leftJoin("posts", "p", ({ users, p }) => p.user_id.eq(users.id))
          .set({ active: false })
          .where(({ p }) => p.id.isNull()),
      {
        pg: { throws: "UPDATE ... JOIN on pg needs .from(table) first." },
        mysql: [
          "UPDATE `users` LEFT JOIN `posts` AS `p` ON (`p`.`user_id` = `users`.`id`) SET `users`.`active` = ? WHERE (`p`.`id` IS NULL)",
          [false],
        ],
        sqlite: { throws: "UPDATE ... JOIN on sqlite needs .from(table) first." },
        mssql: { throws: "UPDATE ... JOIN on mssql needs .from(table) first." },
      },
    )
  })

  it("orderBy or limit on a joined UPDATE throws on mysql", () => {
    const joined = () =>
      roots.mysql
        .update("users")
        .innerJoin("posts", "p", ({ users, p }) => p.user_id.eq(users.id))
        .set({ active: false })
        .where(({ p }) => p.views.gt(10))
    expect(() => joined().limit(1).toSQL()).toThrow("cannot be combined with joins or FROM")
    expect(() => joined().orderBy("age").toSQL()).toThrow("cannot be combined with joins or FROM")
  })

  it("a second source follows the first", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .from("posts", "p")
          .from("staging", "s")
          .set(({ s }) => ({ name: s.name }))
          .where(({ users, p, s }) => and(p.user_id.eq(users.id), s.name.eq(p.title))),
      {
        pg: [
          'UPDATE "users" SET "name" = "s"."name" FROM "posts" AS "p", "staging" AS "s" WHERE (("p"."user_id" = "users"."id") AND ("s"."name" = "p"."title"))',
        ],
        mysql: [
          "UPDATE `users` CROSS JOIN `posts` AS `p` CROSS JOIN `staging` AS `s` SET `users`.`name` = `s`.`name` WHERE ((`p`.`user_id` = `users`.`id`) AND (`s`.`name` = `p`.`title`))",
        ],
        sqlite: [
          'UPDATE "users" SET "name" = "s"."name" FROM "posts" AS "p", "staging" AS "s" WHERE (("p"."user_id" = "users"."id") AND ("s"."name" = "p"."title"))',
        ],
        mssql: [
          "UPDATE [users] SET [name] = [s].[name] FROM [posts] AS [p], [staging] AS [s] WHERE (([p].[user_id] = [users].[id]) AND ([s].[name] = [p].[title]))",
        ],
      },
    )
  })

  it("a repeated source name throws", () => {
    const run = () =>
      roots.pg
        .update("users")
        .from("posts", "p")
        .from("staging", "p" as string)
    expect(run).toThrow('"p" is already in this statement')
  })

  it("orderBy and limit", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .set({ active: false })
          .where(({ users }) => users.age.gt(18))
          .orderBy("age", "DESC")
          .limit(10),
      {
        pg: [
          'WITH "sumak_rows" AS MATERIALIZED (SELECT "id" FROM "users" WHERE ("age" > $1) ORDER BY "age" DESC LIMIT $2 FOR UPDATE) UPDATE "users" SET "active" = $3 WHERE ("id") IN (SELECT "id" FROM "sumak_rows")',
          [18, 10, false],
        ],
        mysql: [
          "UPDATE `users` SET `active` = ? WHERE (`age` > ?) ORDER BY `age` DESC LIMIT ?",
          [false, 18, 10],
        ],
        sqlite: [
          'UPDATE "users" SET "active" = ? WHERE ("age" > ?) ORDER BY "age" DESC LIMIT ?',
          [0, 18, 10],
        ],
        mssql: [
          "WITH [sumak_rows] AS (SELECT TOP (@p0) * FROM [users] WHERE ([age] > @p1) ORDER BY [age] DESC) UPDATE [sumak_rows] SET [active] = @p2",
          [10, 18, false],
        ],
      },
    )
  })

  it("orderBy takes a callback", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .set({ active: false })
          .where(({ users }) => users.age.gt(18))
          .orderBy(({ users }) => users.age.desc())
          .limit(10),
      {
        pg: [
          'WITH "sumak_rows" AS MATERIALIZED (SELECT "id" FROM "users" WHERE ("age" > $1) ORDER BY "age" DESC LIMIT $2 FOR UPDATE) UPDATE "users" SET "active" = $3 WHERE ("id") IN (SELECT "id" FROM "sumak_rows")',
          [18, 10, false],
        ],
        mysql: [
          "UPDATE `users` SET `active` = ? WHERE (`age` > ?) ORDER BY `age` DESC LIMIT ?",
          [false, 18, 10],
        ],
        sqlite: [
          'UPDATE "users" SET "active" = ? WHERE ("age" > ?) ORDER BY "age" DESC LIMIT ?',
          [0, 18, 10],
        ],
        mssql: [
          "WITH [sumak_rows] AS (SELECT TOP (@p0) * FROM [users] WHERE ([age] > @p1) ORDER BY [age] DESC) UPDATE [sumak_rows] SET [active] = @p2",
          [10, 18, false],
        ],
      },
    )
  })

  it("returning names", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .set({ name: "Bea" })
          .where(({ users }) => users.id.eq(1))
          .returning("id", "name"),
      {
        pg: ['UPDATE "users" SET "name" = $1 WHERE ("id" = $2) RETURNING "id", "name"', ["Bea", 1]],
        mysql: { throws: "RETURNING on UPDATE is not supported in mysql" },
        sqlite: [
          'UPDATE "users" SET "name" = ? WHERE ("id" = ?) RETURNING "id", "name"',
          ["Bea", 1],
        ],
        mssql: [
          "UPDATE [users] SET [name] = @p0 OUTPUT INSERTED.[id], INSERTED.[name] WHERE ([id] = @p1)",
          ["Bea", 1],
        ],
      },
    )
  })

  it("returning a callback", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .set({ name: "Bea" })
          .where(({ users }) => users.id.eq(1))
          .returning(({ users }) => ({ ident: users.id })),
      {
        pg: [
          'UPDATE "users" SET "name" = $1 WHERE ("id" = $2) RETURNING "id" AS "ident"',
          ["Bea", 1],
        ],
        mysql: { throws: "RETURNING on UPDATE is not supported in mysql" },
        sqlite: [
          'UPDATE "users" SET "name" = ? WHERE ("id" = ?) RETURNING "id" AS "ident"',
          ["Bea", 1],
        ],
        mssql: [
          "UPDATE [users] SET [name] = @p0 OUTPUT INSERTED.[id] AS [ident] WHERE ([id] = @p1)",
          ["Bea", 1],
        ],
      },
    )
  })

  it("returningAll", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .set({ name: "Bea" })
          .where(({ users }) => users.id.eq(1))
          .returningAll(),
      {
        pg: ['UPDATE "users" SET "name" = $1 WHERE ("id" = $2) RETURNING *', ["Bea", 1]],
        mysql: { throws: "RETURNING on UPDATE is not supported in mysql" },
        sqlite: ['UPDATE "users" SET "name" = ? WHERE ("id" = ?) RETURNING *', ["Bea", 1]],
        mssql: ["UPDATE [users] SET [name] = @p0 OUTPUT INSERTED.* WHERE ([id] = @p1)", ["Bea", 1]],
      },
    )
  })

  it("returning after from", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .from("posts", "p")
          .set(({ p }) => ({ name: p.title }))
          .where(({ users, p }) => p.user_id.eq(users.id))
          .returning("name"),
      {
        pg: [
          'UPDATE "users" SET "name" = "p"."title" FROM "posts" AS "p" WHERE ("p"."user_id" = "users"."id") RETURNING "name"',
        ],
        mysql: { throws: "RETURNING on UPDATE is not supported in mysql" },
        sqlite: [
          'UPDATE "users" SET "name" = "p"."title" FROM "posts" AS "p" WHERE ("p"."user_id" = "users"."id") RETURNING "name"',
        ],
        mssql: [
          "UPDATE [users] SET [name] = [p].[title] OUTPUT INSERTED.[name] FROM [posts] AS [p] WHERE ([p].[user_id] = [users].[id])",
        ],
      },
    )
  })

  it("a CTE in front", () => {
    expectWrite(
      (w, q) =>
        w
          .update("users")
          .with("s", q.selectFrom("staging").select("name"))
          .set({ name: "Bea" })
          .where(({ users }) => users.id.eq(1)),
      {
        pg: [
          'WITH "s" AS (SELECT "name" FROM "staging") UPDATE "users" SET "name" = $1 WHERE ("id" = $2)',
          ["Bea", 1],
        ],
        mysql: [
          "WITH `s` AS (SELECT `name` FROM `staging`) UPDATE `users` SET `name` = ? WHERE (`id` = ?)",
          ["Bea", 1],
        ],
        sqlite: [
          'WITH "s" AS (SELECT "name" FROM "staging") UPDATE "users" SET "name" = ? WHERE ("id" = ?)',
          ["Bea", 1],
        ],
        mssql: [
          "WITH [s] AS (SELECT [name] FROM [staging]) UPDATE [users] SET [name] = @p0 WHERE ([id] = @p1)",
          ["Bea", 1],
        ],
      },
    )
  })

  it("a subquery in the where keeps its own qualifiers", () => {
    expectWrite(
      (w, q) =>
        w
          .update("users")
          .set({ active: false })
          .where(({ users }) =>
            exists(
              q
                .selectFrom("posts")
                .where(({ posts }) => posts.user_id.eq(users.id))
                .select("id"),
            ),
          ),
      {
        pg: [
          'UPDATE "users" SET "active" = $1 WHERE (EXISTS (SELECT "id" FROM "posts" WHERE ("user_id" = "users"."id")))',
          [false],
        ],
        mysql: [
          "UPDATE `users` SET `active` = ? WHERE (EXISTS (SELECT `id` FROM `posts` WHERE (`user_id` = `users`.`id`)))",
          [false],
        ],
        sqlite: [
          'UPDATE "users" SET "active" = ? WHERE (EXISTS (SELECT "id" FROM "posts" WHERE ("user_id" = "users"."id")))',
          [0],
        ],
        mssql: [
          "UPDATE [users] SET [active] = @p0 WHERE (EXISTS (SELECT [id] FROM [posts] WHERE ([user_id] = [users].[id])))",
          [false],
        ],
      },
    )
  })
})

describe("UPDATE builder", () => {
  it("is immutable", () => {
    const base = roots.pg.update("users").set({ name: "Bea" })
    const filtered = base.where(({ users }) => users.id.eq(1))
    expect(() => base.toSQL()).toThrow("WHERE")
    expect(filtered.toSQL().sql).toContain("WHERE")
  })

  it("builds a frozen UPDATE node with the target unqualified", () => {
    const node = roots.pg
      .update("users")
      .set({ name: "Bea" })
      .where(({ users }) => users.id.eq(1))
      .build()
    expect(node.type).toBe("update")
    expect(Object.isFrozen(node)).toBe(true)
    expect(node.where).toEqual({
      type: "binary_op",
      op: "=",
      left: { type: "column_ref", column: "id", table: undefined },
      right: { type: "param", index: 0, value: 1 },
    })
  })

  it("keeps the qualifier when several tables are in play", () => {
    const node = roots.pg
      .update("users")
      .from("posts", "p")
      .set(({ p }) => ({ name: p.title }))
      .where(({ users, p }) => p.user_id.eq(users.id))
      .build()
    expect(node.where).toMatchObject({
      left: { table: "p", column: "user_id" },
      right: { table: "users" },
    })
  })

  it("a table already in the statement cannot be joined under the same name", () => {
    expect(() =>
      roots.pg
        .update("users")
        .from("posts", "p")
        // @ts-expect-error the alias "p" is taken
        .innerJoin("staging", "p", ({ p }) => p.title.eq("x")),
    ).toThrow('"p" is already in this statement')
  })

  it("a callback that forgets to return names the mistake", () => {
    expect(() =>
      roots.pg
        .update("users")
        // @ts-expect-error the callback returns nothing
        .set(() => {})
        .where(({ users }) => users.id.eq(1)),
    ).toThrow("is a return missing")
  })

  it("a table that is not in scope fails loudly", () => {
    expect(() =>
      roots.pg
        .update("users")
        .set({ name: "Bea" })
        // @ts-expect-error posts is not in this statement
        .where(({ posts }) => posts.id.eq(1)),
    ).toThrow('"posts" is not a table in scope here')
  })
})

describe("MySQL UPDATE RETURNING throws", () => {
  it("throws UnsupportedDialectFeatureError", () => {
    const db = sumak({
      dialect: mysqlDialect(),
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
      }),
    })
    expect(() =>
      // @ts-expect-error RETURNING is not available on mysql
      db
        .update("users")
        .set({ name: "Bob" })
        .where(({ users }) => users.id.eq(1))
        .returning("id")
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("PG UPDATE RETURNING still works", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
      }),
    })
    const r = db
      .update("users")
      .set({ name: "Bob" })
      .where(({ users }) => users.id.eq(1))
      .returning("id")
      .toSQL()
    expect(r.sql).toBe('UPDATE "users" SET "name" = $1 WHERE ("id" = $2) RETURNING "id"')
    expect(r.params).toEqual(["Bob", 1])
  })
})
