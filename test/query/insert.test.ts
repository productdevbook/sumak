import { describe, expect, it } from "vitest"

import type { ExpressionNode } from "../../src/ast/nodes.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { val, expr, column } from "../../src/query/expression.ts"
import type { RowSource } from "../../src/query/expression.ts"
import { dateAdd, textSearch } from "../../src/query/functions.ts"
import { sql } from "../../src/query/sql.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { expectWrite, roots, selects } from "./write-fixture.ts"

/** The query with each alias on the node itself, as a hand-built AST may have it. */
function ownAliases<R>(query: RowSource<R>): RowSource<R> {
  const node = query.build()
  const columns = node.columns.map((c) =>
    c.type === "aliased_expr" ? ({ ...c.expr, alias: c.alias } as ExpressionNode) : c,
  )
  return { build: () => ({ ...node, columns }) } as RowSource<R>
}

describe("INSERT SQL on every dialect", () => {
  it("inserts one row", () => {
    expectWrite((w) => w.insertInto("users").values({ name: "Ann", age: 30, tenant_id: 1 }), {
      pg: ['INSERT INTO "users" ("name", "age", "tenant_id") VALUES ($1, $2, $3)', ["Ann", 30, 1]],
      mysql: ["INSERT INTO `users` (`name`, `age`, `tenant_id`) VALUES (?, ?, ?)", ["Ann", 30, 1]],
      sqlite: ['INSERT INTO "users" ("name", "age", "tenant_id") VALUES (?, ?, ?)', ["Ann", 30, 1]],
      mssql: [
        "INSERT INTO [users] ([name], [age], [tenant_id]) VALUES (@p0, @p1, @p2)",
        ["Ann", 30, 1],
      ],
    })
  })

  it("one method inserts several rows", () => {
    expectWrite(
      (w) =>
        w.insertInto("users").values([
          { name: "Ann", age: 30, tenant_id: 1 },
          { name: "Bob", age: 31, tenant_id: 1 },
        ]),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES ($1, $2, $3), ($4, $5, $6)',
          ["Ann", 30, 1, "Bob", 31, 1],
        ],
        mysql: [
          "INSERT INTO `users` (`name`, `age`, `tenant_id`) VALUES (?, ?, ?), (?, ?, ?)",
          ["Ann", 30, 1, "Bob", 31, 1],
        ],
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES (?, ?, ?), (?, ?, ?)',
          ["Ann", 30, 1, "Bob", 31, 1],
        ],
        mssql: [
          "INSERT INTO [users] ([name], [age], [tenant_id]) VALUES (@p0, @p1, @p2), (@p3, @p4, @p5)",
          ["Ann", 30, 1, "Bob", 31, 1],
        ],
      },
    )
  })

  it("rows that omit different optional columns use DEFAULT where the dialect has it", () => {
    expectWrite(
      (w) =>
        w.insertInto("users").values([
          { name: "Ann", age: 30, tenant_id: 1, email: "a@x.io" },
          { name: "Bob", age: 31, tenant_id: 1, role: "admin" },
        ]),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id", "email", "role") VALUES ($1, $2, $3, $4, DEFAULT), ($5, $6, $7, DEFAULT, $8)',
          ["Ann", 30, 1, "a@x.io", "Bob", 31, 1, "admin"],
        ],
        mysql: [
          "INSERT INTO `users` (`name`, `age`, `tenant_id`, `email`, `role`) VALUES (?, ?, ?, ?, DEFAULT), (?, ?, ?, DEFAULT, ?)",
          ["Ann", 30, 1, "a@x.io", "Bob", 31, 1, "admin"],
        ],
        sqlite: {
          throws: ".values() rows that omit different columns (SQLite has no DEFAULT in VA",
        },
        mssql: [
          "INSERT INTO [users] ([name], [age], [tenant_id], [email], [role]) VALUES (@p0, @p1, @p2, @p3, DEFAULT), (@p4, @p5, @p6, DEFAULT, @p7)",
          ["Ann", 30, 1, "a@x.io", "Bob", 31, 1, "admin"],
        ],
      },
    )
  })

  it("values accept expressions", () => {
    expectWrite(
      (w) =>
        w
          .insertInto("users")
          .values({ name: "Ann", age: 30, tenant_id: 1, created_at: expr(sql`CURRENT_TIMESTAMP`) }),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id", "created_at") VALUES ($1, $2, $3, CURRENT_TIMESTAMP)',
          ["Ann", 30, 1],
        ],
        mysql: [
          "INSERT INTO `users` (`name`, `age`, `tenant_id`, `created_at`) VALUES (?, ?, ?, CURRENT_TIMESTAMP)",
          ["Ann", 30, 1],
        ],
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id", "created_at") VALUES (?, ?, ?, CURRENT_TIMESTAMP)',
          ["Ann", 30, 1],
        ],
        mssql: [
          "INSERT INTO [users] ([name], [age], [tenant_id], [created_at]) VALUES (@p0, @p1, @p2, CURRENT_TIMESTAMP)",
          ["Ann", 30, 1],
        ],
      },
    )
  })

  it("values accept an expression built from the query core", () => {
    expectWrite(
      (w) => w.insertInto("users").values({ name: val("Ann"), age: val(30), tenant_id: 1 }),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES ($1, $2, $3)',
          ["Ann", 30, 1],
        ],
        mysql: [
          "INSERT INTO `users` (`name`, `age`, `tenant_id`) VALUES (?, ?, ?)",
          ["Ann", 30, 1],
        ],
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES (?, ?, ?)',
          ["Ann", 30, 1],
        ],
        mssql: [
          "INSERT INTO [users] ([name], [age], [tenant_id]) VALUES (@p0, @p1, @p2)",
          ["Ann", 30, 1],
        ],
      },
    )
  })

  it("an undefined value counts as omitted", () => {
    expectWrite(
      (w) => w.insertInto("users").values({ name: "Ann", age: 30, tenant_id: 1, email: undefined }),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES ($1, $2, $3)',
          ["Ann", 30, 1],
        ],
        mysql: [
          "INSERT INTO `users` (`name`, `age`, `tenant_id`) VALUES (?, ?, ?)",
          ["Ann", 30, 1],
        ],
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES (?, ?, ?)',
          ["Ann", 30, 1],
        ],
        mssql: [
          "INSERT INTO [users] ([name], [age], [tenant_id]) VALUES (@p0, @p1, @p2)",
          ["Ann", 30, 1],
        ],
      },
    )
  })

  it("values twice appends rows", () => {
    expectWrite(
      (w) =>
        w
          .insertInto("users")
          .values({ name: "Ann", age: 30, tenant_id: 1 })
          .values({ name: "Bob", age: 31, tenant_id: 1 }),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES ($1, $2, $3), ($4, $5, $6)',
          ["Ann", 30, 1, "Bob", 31, 1],
        ],
        mysql: [
          "INSERT INTO `users` (`name`, `age`, `tenant_id`) VALUES (?, ?, ?), (?, ?, ?)",
          ["Ann", 30, 1, "Bob", 31, 1],
        ],
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES (?, ?, ?), (?, ?, ?)',
          ["Ann", 30, 1, "Bob", 31, 1],
        ],
        mssql: [
          "INSERT INTO [users] ([name], [age], [tenant_id]) VALUES (@p0, @p1, @p2), (@p3, @p4, @p5)",
          ["Ann", 30, 1, "Bob", 31, 1],
        ],
      },
    )
  })

  it("an empty row throws", () => {
    expectWrite((w) => w.insertInto("users").values({} as never), {
      pg: { throws: ".values({}) requires at least one column: an empty object would produc" },
      mysql: { throws: ".values({}) requires at least one column: an empty object would produc" },
      sqlite: { throws: ".values({}) requires at least one column: an empty object would produc" },
      mssql: { throws: ".values({}) requires at least one column: an empty object would produc" },
    })
  })

  it("no rows throws", () => {
    expectWrite((w) => w.insertInto("users").values([]), {
      pg: { throws: ".values([]) requires at least one row: an empty array would emit an IN" },
      mysql: { throws: ".values([]) requires at least one row: an empty array would emit an IN" },
      sqlite: { throws: ".values([]) requires at least one row: an empty array would emit an IN" },
      mssql: { throws: ".values([]) requires at least one row: an empty array would emit an IN" },
    })
  })

  it("nothing to insert throws", () => {
    expectWrite((w) => w.insertInto("users"), {
      pg: { throws: "The INSERT has nothing to insert: call .values(), .fromSelect() or .de" },
      mysql: { throws: "The INSERT has nothing to insert: call .values(), .fromSelect() or .de" },
      sqlite: { throws: "The INSERT has nothing to insert: call .values(), .fromSelect() or .de" },
      mssql: { throws: "The INSERT has nothing to insert: call .values(), .fromSelect() or .de" },
    })
  })

  it("returning names", () => {
    expectWrite(
      (w) =>
        w
          .insertInto("users")
          .values({ name: "Ann", age: 30, tenant_id: 1 })
          .returning("id", "name"),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES ($1, $2, $3) RETURNING "id", "name"',
          ["Ann", 30, 1],
        ],
        mysql: { throws: "RETURNING is not supported in mysql" },
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES (?, ?, ?) RETURNING "id", "name"',
          ["Ann", 30, 1],
        ],
        mssql: [
          "INSERT INTO [users] ([name], [age], [tenant_id]) OUTPUT INSERTED.[id], INSERTED.[name] VALUES (@p0, @p1, @p2)",
          ["Ann", 30, 1],
        ],
      },
    )
  })

  it("returning a callback of aliased expressions", () => {
    expectWrite(
      (w) =>
        w
          .insertInto("users")
          .values({ name: "Ann", age: 30, tenant_id: 1 })
          .returning(({ users }) => ({ userId: users.id, who: users.name })),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES ($1, $2, $3) RETURNING "id" AS "userId", "name" AS "who"',
          ["Ann", 30, 1],
        ],
        mysql: { throws: "RETURNING is not supported in mysql" },
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES (?, ?, ?) RETURNING "id" AS "userId", "name" AS "who"',
          ["Ann", 30, 1],
        ],
        mssql: [
          "INSERT INTO [users] ([name], [age], [tenant_id]) OUTPUT INSERTED.[id] AS [userId], INSERTED.[name] AS [who] VALUES (@p0, @p1, @p2)",
          ["Ann", 30, 1],
        ],
      },
    )
  })

  it("returning a callback with one field", () => {
    expectWrite(
      (w) =>
        w
          .insertInto("users")
          .values({ name: "Ann", age: 30, tenant_id: 1 })
          .returning(({ users }) => ({ ident: users.id })),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES ($1, $2, $3) RETURNING "id" AS "ident"',
          ["Ann", 30, 1],
        ],
        mysql: { throws: "RETURNING is not supported in mysql" },
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES (?, ?, ?) RETURNING "id" AS "ident"',
          ["Ann", 30, 1],
        ],
        mssql: [
          "INSERT INTO [users] ([name], [age], [tenant_id]) OUTPUT INSERTED.[id] AS [ident] VALUES (@p0, @p1, @p2)",
          ["Ann", 30, 1],
        ],
      },
    )
  })

  it("returning aliased items", () => {
    expectWrite(
      (w) =>
        w
          .insertInto("users")
          .values({ name: "Ann", age: 30, tenant_id: 1 })
          .returning(column("id").as("ident")),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES ($1, $2, $3) RETURNING "id" AS "ident"',
          ["Ann", 30, 1],
        ],
        mysql: { throws: "RETURNING is not supported in mysql" },
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES (?, ?, ?) RETURNING "id" AS "ident"',
          ["Ann", 30, 1],
        ],
        mssql: [
          "INSERT INTO [users] ([name], [age], [tenant_id]) OUTPUT INSERTED.[id] AS [ident] VALUES (@p0, @p1, @p2)",
          ["Ann", 30, 1],
        ],
      },
    )
  })

  it("returningAll", () => {
    expectWrite(
      (w) => w.insertInto("users").values({ name: "Ann", age: 30, tenant_id: 1 }).returningAll(),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES ($1, $2, $3) RETURNING *',
          ["Ann", 30, 1],
        ],
        mysql: { throws: "RETURNING is not supported in mysql" },
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES (?, ?, ?) RETURNING *',
          ["Ann", 30, 1],
        ],
        mssql: [
          "INSERT INTO [users] ([name], [age], [tenant_id]) OUTPUT INSERTED.* VALUES (@p0, @p1, @p2)",
          ["Ann", 30, 1],
        ],
      },
    )
  })

  it("returning accumulates", () => {
    expectWrite(
      (w) =>
        w
          .insertInto("users")
          .values({ name: "Ann", age: 30, tenant_id: 1 })
          .returning("id")
          .returning("name"),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES ($1, $2, $3) RETURNING "id", "name"',
          ["Ann", 30, 1],
        ],
        mysql: { throws: "RETURNING is not supported in mysql" },
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES (?, ?, ?) RETURNING "id", "name"',
          ["Ann", 30, 1],
        ],
        mssql: [
          "INSERT INTO [users] ([name], [age], [tenant_id]) OUTPUT INSERTED.[id], INSERTED.[name] VALUES (@p0, @p1, @p2)",
          ["Ann", 30, 1],
        ],
      },
    )
  })

  it("fromSelect lists the columns", () => {
    expectWrite(
      (w, q) =>
        w.insertInto("users").fromSelect(
          ["name", "age", "tenant_id"],
          q
            .selectFrom("staging")
            .select("name", "age")
            .select({ tenant_id: val(7) }),
        ),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") SELECT "name", "age", $1 AS "tenant_id" FROM "staging"',
          [7],
        ],
        mysql: [
          "INSERT INTO `users` (`name`, `age`, `tenant_id`) SELECT `name`, `age`, ? AS `tenant_id` FROM `staging`",
          [7],
        ],
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id") SELECT "name", "age", ? AS "tenant_id" FROM "staging"',
          [7],
        ],
        mssql: [
          "INSERT INTO [users] ([name], [age], [tenant_id]) SELECT [name], [age], @p0 AS [tenant_id] FROM [staging]",
          [7],
        ],
      },
    )
  })

  it("fromSelect reorders the query to the column list", () => {
    expectWrite(
      (w, q) =>
        w.insertInto("users").fromSelect(
          ["name", "age", "tenant_id"],
          q
            .selectFrom("staging")
            .select({ tenant_id: val(7) })
            .select("age", "name"),
        ),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") SELECT "name", "age", $1 AS "tenant_id" FROM "staging"',
          [7],
        ],
        mysql: [
          "INSERT INTO `users` (`name`, `age`, `tenant_id`) SELECT `name`, `age`, ? AS `tenant_id` FROM `staging`",
          [7],
        ],
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id") SELECT "name", "age", ? AS "tenant_id" FROM "staging"',
          [7],
        ],
        mssql: [
          "INSERT INTO [users] ([name], [age], [tenant_id]) SELECT [name], [age], @p0 AS [tenant_id] FROM [staging]",
          [7],
        ],
      },
    )
  })

  it("fromSelect takes a date interval that carries its own alias", () => {
    expectWrite(
      (w, q) =>
        w.insertInto("users").fromSelect(
          ["name", "age", "tenant_id", "created_at"],
          ownAliases(
            q.selectFrom("posts").select(({ posts }) => ({
              name: posts.title,
              age: posts.views,
              tenant_id: posts.user_id,
              created_at: dateAdd(posts.deleted_at, 1, "day"),
            })),
          ),
        ),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id", "created_at") SELECT "title" AS "name", "views" AS "age", "user_id" AS "tenant_id", ("deleted_at" + INTERVAL \'1 days\') AS "created_at" FROM "posts"',
        ],
        mysql: [
          "INSERT INTO `users` (`name`, `age`, `tenant_id`, `created_at`) SELECT `title` AS `name`, `views` AS `age`, `user_id` AS `tenant_id`, DATE_ADD(`deleted_at`, INTERVAL 1 DAY) AS `created_at` FROM `posts`",
        ],
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id", "created_at") SELECT "title" AS "name", "views" AS "age", "user_id" AS "tenant_id", datetime("deleted_at", \'+1 days\') AS "created_at" FROM "posts"',
        ],
        mssql: [
          "INSERT INTO [users] ([name], [age], [tenant_id], [created_at]) SELECT [title] AS [name], [views] AS [age], [user_id] AS [tenant_id], DATEADD(day, 1, [deleted_at]) AS [created_at] FROM [posts]",
        ],
      },
    )
  })

  it("fromSelect takes a text search that carries its own alias", () => {
    expectWrite(
      (w, q) =>
        w.insertInto("users").fromSelect(
          ["name", "age", "tenant_id", "active"],
          ownAliases(
            q.selectFrom("posts").select(({ posts }) => ({
              name: posts.title,
              age: posts.views,
              tenant_id: posts.user_id,
              active: textSearch([posts.title], "sumak"),
            })),
          ),
        ),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id", "active") SELECT "title" AS "name", "views" AS "age", "user_id" AS "tenant_id", (to_tsvector("title") @@ to_tsquery($1)) AS "active" FROM "posts"',
          ["sumak"],
        ],
        mysql: [
          "INSERT INTO `users` (`name`, `age`, `tenant_id`, `active`) SELECT `title` AS `name`, `views` AS `age`, `user_id` AS `tenant_id`, MATCH(`title`) AGAINST(?) AS `active` FROM `posts`",
          ["sumak"],
        ],
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id", "active") SELECT "title" AS "name", "views" AS "age", "user_id" AS "tenant_id", ("title" MATCH ?) AS "active" FROM "posts"',
          ["sumak"],
        ],
        mssql: [
          "INSERT INTO [users] ([name], [age], [tenant_id], [active]) SELECT [title] AS [name], [views] AS [age], [user_id] AS [tenant_id], CASE WHEN CONTAINS(([title]), @p0) THEN 1 ELSE 0 END AS [active] FROM [posts]",
          ["sumak"],
        ],
      },
    )
  })

  it("fromSelect takes a filtered query", () => {
    expectWrite(
      (w, q) =>
        w.insertInto("users").fromSelect(
          ["name", "age", "tenant_id"],
          q
            .selectFrom("staging")
            .where(({ staging }) => staging.age.gt(18))
            .select("name", "age")
            .select({ tenant_id: val(7) }),
        ),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") SELECT "name", "age", $1 AS "tenant_id" FROM "staging" WHERE ("age" > $2)',
          [7, 18],
        ],
        mysql: [
          "INSERT INTO `users` (`name`, `age`, `tenant_id`) SELECT `name`, `age`, ? AS `tenant_id` FROM `staging` WHERE (`age` > ?)",
          [7, 18],
        ],
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id") SELECT "name", "age", ? AS "tenant_id" FROM "staging" WHERE ("age" > ?)',
          [7, 18],
        ],
        mssql: [
          "INSERT INTO [users] ([name], [age], [tenant_id]) SELECT [name], [age], @p0 AS [tenant_id] FROM [staging] WHERE ([age] > @p1)",
          [7, 18],
        ],
      },
    )
  })

  it("defaultValues", () => {
    expectWrite((w) => w.insertInto("users").defaultValues(), {
      pg: ['INSERT INTO "users" DEFAULT VALUES'],
      mysql: ["INSERT INTO `users` () VALUES ()"],
      sqlite: ['INSERT INTO "users" DEFAULT VALUES'],
      mssql: ["INSERT INTO [users] DEFAULT VALUES"],
    })
  })

  it("values and defaultValues cannot be mixed", () => {
    expectWrite(
      (w) => w.insertInto("users").values({ name: "Ann", age: 30, tenant_id: 1 }).defaultValues(),
      {
        pg: { throws: ".defaultValues() cannot be combined with .values(): an INSERT has one " },
        mysql: { throws: ".defaultValues() cannot be combined with .values(): an INSERT has one " },
        sqlite: {
          throws: ".defaultValues() cannot be combined with .values(): an INSERT has one ",
        },
        mssql: { throws: ".defaultValues() cannot be combined with .values(): an INSERT has one " },
      },
    )
  })

  it("onConflict doNothing with a target", () => {
    expectWrite(
      (w) =>
        w
          .insertInto("users")
          .values({ name: "Ann", age: 30, tenant_id: 1 })
          .onConflict(["id"])
          .doNothing(),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES ($1, $2, $3) ON CONFLICT ("id") DO NOTHING',
          ["Ann", 30, 1],
        ],
        mysql: [
          "INSERT INTO `users` (`name`, `age`, `tenant_id`) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE `id` = `id`",
          ["Ann", 30, 1],
        ],
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES (?, ?, ?) ON CONFLICT ("id") DO NOTHING',
          ["Ann", 30, 1],
        ],
        mssql: {
          throws:
            "onConflict([id]) without a value for id (the MERGE matches on the inserted values) is not supported in mssql",
        },
      },
    )
  })

  it("onConflict doNothing without a target", () => {
    expectWrite(
      (w) =>
        w
          .insertInto("users")
          .values({ name: "Ann", age: 30, tenant_id: 1 })
          .onConflict()
          .doNothing(),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          ["Ann", 30, 1],
        ],
        mysql: [
          "INSERT INTO `users` (`name`, `age`, `tenant_id`) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE `name` = `name`",
          ["Ann", 30, 1],
        ],
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
          ["Ann", 30, 1],
        ],
        mssql: [
          "INSERT INTO [users] ([name], [age], [tenant_id]) VALUES (@p0, @p1, @p2)",
          ["Ann", 30, 1],
        ],
      },
    )
  })

  it("onConflict doUpdate from excluded and the current row", () => {
    expectWrite(
      (w) =>
        w
          .insertInto("users")
          .values({ name: "Ann", age: 30, tenant_id: 1 })
          .onConflict(["id"])
          .doUpdate(({ users, excluded }) => ({ name: excluded.name, age: users.age.add(1) })),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES ($1, $2, $3) ON CONFLICT ("id") DO UPDATE SET "name" = "excluded"."name", "age" = ("users"."age" + $4)',
          ["Ann", 30, 1, 1],
        ],
        mysql: [
          "INSERT INTO `users` (`name`, `age`, `tenant_id`) VALUES (?, ?, ?) AS `new` ON DUPLICATE KEY UPDATE `name` = `new`.`name`, `age` = (`users`.`age` + ?)",
          ["Ann", 30, 1, 1],
        ],
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES (?, ?, ?) ON CONFLICT ("id") DO UPDATE SET "name" = "excluded"."name", "age" = ("users"."age" + ?)',
          ["Ann", 30, 1, 1],
        ],
        mssql: {
          throws:
            "onConflict([id]) without a value for id (the MERGE matches on the inserted values) is not supported in mssql",
        },
      },
    )
  })

  it("onConflict doUpdate with plain values", () => {
    expectWrite(
      (w) =>
        w
          .insertInto("users")
          .values({ name: "Ann", age: 30, tenant_id: 1 })
          .onConflict(["id"])
          .doUpdate({ role: "admin" }),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES ($1, $2, $3) ON CONFLICT ("id") DO UPDATE SET "role" = $4',
          ["Ann", 30, 1, "admin"],
        ],
        mysql: [
          "INSERT INTO `users` (`name`, `age`, `tenant_id`) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE `role` = ?",
          ["Ann", 30, 1, "admin"],
        ],
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES (?, ?, ?) ON CONFLICT ("id") DO UPDATE SET "role" = ?',
          ["Ann", 30, 1, "admin"],
        ],
        mssql: {
          throws:
            "onConflict([id]) without a value for id (the MERGE matches on the inserted values) is not supported in mssql",
        },
      },
    )
  })

  it("onConflict doUpdate with a where", () => {
    expectWrite(
      (w) =>
        w
          .insertInto("users")
          .values({ name: "Ann", age: 30, tenant_id: 1 })
          .onConflict(["id"])
          .doUpdate(
            ({ excluded }) => ({ name: excluded.name }),
            ({ users, excluded }) => users.age.lt(excluded.age),
          ),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES ($1, $2, $3) ON CONFLICT ("id") DO UPDATE SET "name" = "excluded"."name" WHERE ("users"."age" < "excluded"."age")',
          ["Ann", 30, 1],
        ],
        mysql: {
          throws:
            ".doUpdate(set, where) (ON DUPLICATE KEY UPDATE cannot take a condition) is not supported in mysql",
        },
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES (?, ?, ?) ON CONFLICT ("id") DO UPDATE SET "name" = "excluded"."name" WHERE ("users"."age" < "excluded"."age")',
          ["Ann", 30, 1],
        ],
        mssql: {
          throws:
            "onConflict([id]) without a value for id (the MERGE matches on the inserted values) is not supported in mssql",
        },
      },
    )
  })

  it("onConflict on a constraint", () => {
    expectWrite(
      (w) =>
        w
          .insertInto("users")
          .values({ name: "Ann", age: 30, tenant_id: 1 })
          .onConflict({ constraint: "users_email_key" })
          .doNothing(),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES ($1, $2, $3) ON CONFLICT ON CONSTRAINT "users_email_key" DO NOTHING',
          ["Ann", 30, 1],
        ],
        mysql: { throws: "ON CONFLICT ON CONSTRAINT is not supported in mysql" },
        sqlite: { throws: "ON CONFLICT ON CONSTRAINT is not supported in sqlite" },
        mssql: { throws: "ON CONFLICT ON CONSTRAINT is not supported in mssql" },
      },
    )
  })

  it("onConflict doUpdate without a target throws", () => {
    expectWrite(
      (w) =>
        (
          w
            .insertInto("users")
            .values({ name: "Ann", age: 30, tenant_id: 1 })
            .onConflict() as never as { doUpdate(set: object): { toSQL(): never } }
        ).doUpdate({ name: "x" }),
      {
        pg: { throws: ".doUpdate() needs a conflict target: pass the columns to onConflict([." },
        mysql: { throws: ".doUpdate() needs a conflict target: pass the columns to onConflict([." },
        sqlite: {
          throws: ".doUpdate() needs a conflict target: pass the columns to onConflict([.",
        },
        mssql: { throws: ".doUpdate() needs a conflict target: pass the columns to onConflict([." },
      },
    )
  })

  it("orIgnore", () => {
    expectWrite(
      (w) => w.insertInto("users").values({ name: "Ann", age: 30, tenant_id: 1 }).orIgnore(),
      {
        pg: { throws: "INSERT OR IGNORE is not supported in pg" },
        mysql: { throws: "INSERT OR IGNORE is not supported in mysql" },
        sqlite: [
          'INSERT OR IGNORE INTO "users" ("name", "age", "tenant_id") VALUES (?, ?, ?)',
          ["Ann", 30, 1],
        ],
        mssql: { throws: "INSERT OR IGNORE is not supported in mssql" },
      },
    )
  })

  it("orReplace", () => {
    expectWrite(
      (w) => w.insertInto("users").values({ name: "Ann", age: 30, tenant_id: 1 }).orReplace(),
      {
        pg: { throws: "INSERT OR REPLACE is not supported in pg" },
        mysql: { throws: "INSERT OR REPLACE is not supported in mysql" },
        sqlite: [
          'INSERT OR REPLACE INTO "users" ("name", "age", "tenant_id") VALUES (?, ?, ?)',
          ["Ann", 30, 1],
        ],
        mssql: { throws: "INSERT OR REPLACE is not supported in mssql" },
      },
    )
  })

  it("overridingSystemValue", () => {
    expectWrite(
      (w) =>
        w
          .insertInto("users")
          .values({ id: 9, name: "Ann", age: 30, tenant_id: 1 })
          .overridingSystemValue(),
      {
        pg: [
          'INSERT INTO "users" ("id", "name", "age", "tenant_id") OVERRIDING SYSTEM VALUE VALUES ($1, $2, $3, $4)',
          [9, "Ann", 30, 1],
        ],
        mysql: { throws: "OVERRIDING SYSTEM/USER VALUE is not supported in mysql" },
        sqlite: { throws: "OVERRIDING SYSTEM/USER VALUE is not supported in sqlite" },
        mssql: { throws: "OVERRIDING SYSTEM/USER VALUE is not supported in mssql" },
      },
    )
  })

  it("overridingUserValue", () => {
    expectWrite(
      (w) =>
        w
          .insertInto("users")
          .values({ id: 9, name: "Ann", age: 30, tenant_id: 1 })
          .overridingUserValue(),
      {
        pg: [
          'INSERT INTO "users" ("id", "name", "age", "tenant_id") OVERRIDING USER VALUE VALUES ($1, $2, $3, $4)',
          [9, "Ann", 30, 1],
        ],
        mysql: { throws: "OVERRIDING SYSTEM/USER VALUE is not supported in mysql" },
        sqlite: { throws: "OVERRIDING SYSTEM/USER VALUE is not supported in sqlite" },
        mssql: { throws: "OVERRIDING SYSTEM/USER VALUE is not supported in mssql" },
      },
    )
  })

  it("a CTE in front", () => {
    expectWrite(
      (w, q) =>
        w
          .insertInto("users")
          .with("s", q.selectFrom("staging").select("name"))
          .values({ name: "Ann", age: 30, tenant_id: 1 }),
      {
        pg: [
          'WITH "s" AS (SELECT "name" FROM "staging") INSERT INTO "users" ("name", "age", "tenant_id") VALUES ($1, $2, $3)',
          ["Ann", 30, 1],
        ],
        mysql: { throws: "use fromSelect" },
        sqlite: [
          'WITH "s" AS (SELECT "name" FROM "staging") INSERT INTO "users" ("name", "age", "tenant_id") VALUES (?, ?, ?)',
          ["Ann", 30, 1],
        ],
        mssql: [
          "WITH [s] AS (SELECT [name] FROM [staging]) INSERT INTO [users] ([name], [age], [tenant_id]) VALUES (@p0, @p1, @p2)",
          ["Ann", 30, 1],
        ],
      },
    )
  })

  it("a CTE in front of fromSelect", () => {
    expectWrite(
      (w, q) =>
        w
          .insertInto("users")
          .with("s", q.selectFrom("staging").select("name"))
          .fromSelect(
            ["name", "age", "tenant_id"],
            q
              .selectFrom("s" as "staging")
              .select("name", "age")
              .select({ tenant_id: val(7) }),
          ),
      {
        pg: [
          'WITH "s" AS (SELECT "name" FROM "staging") INSERT INTO "users" ("name", "age", "tenant_id") SELECT "name", "age", $1 AS "tenant_id" FROM "s"',
          [7],
        ],
        mysql: [
          "INSERT INTO `users` (`name`, `age`, `tenant_id`) WITH `s` AS (SELECT `name` FROM `staging`) SELECT `name`, `age`, ? AS `tenant_id` FROM `s`",
          [7],
        ],
        sqlite: [
          'WITH "s" AS (SELECT "name" FROM "staging") INSERT INTO "users" ("name", "age", "tenant_id") SELECT "name", "age", ? AS "tenant_id" FROM "s"',
          [7],
        ],
        mssql: [
          "WITH [s] AS (SELECT [name] FROM [staging]) INSERT INTO [users] ([name], [age], [tenant_id]) SELECT [name], [age], @p0 AS [tenant_id] FROM [s]",
          [7],
        ],
      },
    )
  })

  it("onConflict after fromSelect keeps SQLite's parser out of the join", () => {
    expectWrite(
      (w, q) =>
        w
          .insertInto("users")
          .fromSelect(
            ["name", "age", "tenant_id"],
            q
              .selectFrom("staging")
              .select("name", "age")
              .select({ tenant_id: val(7) }),
          )
          .onConflict(["id"])
          .doNothing(),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") SELECT "name", "age", $1 AS "tenant_id" FROM "staging" ON CONFLICT ("id") DO NOTHING',
          [7],
        ],
        mysql: [
          "INSERT INTO `users` (`name`, `age`, `tenant_id`) SELECT `name`, `age`, ? AS `tenant_id` FROM `staging` ON DUPLICATE KEY UPDATE `id` = `id`",
          [7],
        ],
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id") SELECT "name", "age", ? AS "tenant_id" FROM "staging" WHERE true ON CONFLICT ("id") DO NOTHING',
          [7],
        ],
        mssql: {
          throws:
            "onConflict([id]) without a value for id (the MERGE matches on the inserted values) is not supported in mssql",
        },
      },
    )
  })

  it("onConflict after a filtered fromSelect adds nothing", () => {
    expectWrite(
      (w, q) =>
        w
          .insertInto("users")
          .fromSelect(
            ["name", "age", "tenant_id"],
            q
              .selectFrom("staging")
              .where(({ staging }) => staging.age.gt(18))
              .select("name", "age")
              .select({ tenant_id: val(7) }),
          )
          .onConflict(["id"])
          .doNothing(),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") SELECT "name", "age", $1 AS "tenant_id" FROM "staging" WHERE ("age" > $2) ON CONFLICT ("id") DO NOTHING',
          [7, 18],
        ],
        mysql: [
          "INSERT INTO `users` (`name`, `age`, `tenant_id`) SELECT `name`, `age`, ? AS `tenant_id` FROM `staging` WHERE (`age` > ?) ON DUPLICATE KEY UPDATE `id` = `id`",
          [7, 18],
        ],
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id") SELECT "name", "age", ? AS "tenant_id" FROM "staging" WHERE ("age" > ?) ON CONFLICT ("id") DO NOTHING',
          [7, 18],
        ],
        mssql: {
          throws:
            "onConflict([id]) without a value for id (the MERGE matches on the inserted values) is not supported in mssql",
        },
      },
    )
  })

  it("a schema-qualified table", () => {
    expectWrite(
      (w) => w.insertInto("audit.users" as "users").values({ name: "Ann", age: 30, tenant_id: 1 }),
      {
        pg: [
          'INSERT INTO "audit"."users" ("name", "age", "tenant_id") VALUES ($1, $2, $3)',
          ["Ann", 30, 1],
        ],
        mysql: [
          "INSERT INTO `audit`.`users` (`name`, `age`, `tenant_id`) VALUES (?, ?, ?)",
          ["Ann", 30, 1],
        ],
        sqlite: [
          'INSERT INTO "audit"."users" ("name", "age", "tenant_id") VALUES (?, ?, ?)',
          ["Ann", 30, 1],
        ],
        mssql: [
          "INSERT INTO [audit].[users] ([name], [age], [tenant_id]) VALUES (@p0, @p1, @p2)",
          ["Ann", 30, 1],
        ],
      },
    )
  })
})

describe("INSERT builder", () => {
  it("is immutable: a builder keeps its own state", () => {
    const base = roots.pg.insertInto("users")
    const one = base.values({ name: "Ann", age: 30, tenant_id: 1 })
    const two = one.returning("id")
    expect(() => base.toSQL()).toThrow("nothing to insert")
    expect(one.toSQL().sql).not.toContain("RETURNING")
    expect(two.toSQL().sql).toContain("RETURNING")
  })

  it("builds a frozen INSERT node", () => {
    const node = roots.pg
      .insertInto("users")
      .values({ name: "Ann", age: 30, tenant_id: 1 })
      .returning("id")
      .build()
    expect(node.type).toBe("insert")
    expect(Object.isFrozen(node)).toBe(true)
    expect(Object.isFrozen(node.values[0])).toBe(true)
    expect(node.columns).toEqual(["name", "age", "tenant_id"])
  })

  it("binds user values as parameters", () => {
    const { sql, params } = roots.pg
      .insertInto("users")
      .values({ name: "x'); DROP TABLE users; --", age: 30, tenant_id: 1 })
      .toSQL()
    expect(sql).not.toContain("DROP")
    expect(params[0]).toBe("x'); DROP TABLE users; --")
  })

  it("a fromSelect query that selects with a set operation must already be in column order", () => {
    const first = selects.pg
      .selectFrom("staging")
      .select("age", "name")
      .select({ tenant_id: val(1) })
    const second = selects.pg
      .selectFrom("staging")
      .select("age", "name")
      .select({ tenant_id: val(1) })
    expect(() =>
      roots.pg
        .insertInto("users")
        .fromSelect(["name", "age", "tenant_id"], first.union(second))
        .toSQL(),
    ).toThrow("same order")
  })

  it("fromSelect needs named columns", () => {
    const star = selects.pg.selectFrom("staging").selectAll()
    expect(() =>
      roots.pg
        .insertInto("users")
        // @ts-expect-error a SELECT * has no columns to check against the list
        .fromSelect(["name", "age", "email"], star)
        .toSQL(),
    ).toThrow("named columns")
  })
})

describe("valuesMany empty input", () => {
  it("throws with a helpful message on empty rows array", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
      }),
    })
    expect(() => db.insertInto("users").values([])).toThrow(/at least one row/)
  })

  it("throws on .values({}) with an empty object", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
      }),
    })
    expect(() =>
      db
        .insertInto("users")
        .values({} as any)
        .build(),
    ).toThrow(/at least one column/)
  })
})

describe("InsertBuilder.defaultValues() refuses conflicting state", () => {
  const db = sumak({
    dialect: pgDialect(),
    schema: defineSchema({ tables: { users: { id: serial().primaryKey(), name: text() } } }),
  })

  it("defaultValues() emits DEFAULT VALUES with no columns and no rows", () => {
    const node = db.insertInto("users").defaultValues().build()
    expect(node.columns).toEqual([])
    expect(node.values).toEqual([])
    expect(node.defaultValues).toBe(true)
    const r = db.compile(node)
    expect(r.sql).toContain("DEFAULT VALUES")
    expect(r.sql).not.toContain('"name"')
  })

  it(".values(...).defaultValues() throws instead of mixing the two sources", () => {
    expect(() => db.insertInto("users").values({ name: "a" }).defaultValues()).toThrow(
      /cannot be combined with \.values\(\)/,
    )
  })

  it(".fromSelect(q).defaultValues() throws instead of mixing the two sources", () => {
    const source = db.selectFrom("users").select("id", "name")
    expect(() => db.insertInto("users").fromSelect(["id", "name"], source).defaultValues()).toThrow(
      /cannot be combined with \.fromSelect\(\)/,
    )
  })
})
