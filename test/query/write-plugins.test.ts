import { describe, expect, it } from "vitest"

import { QueryFlags } from "../../src/ast/nodes.ts"
import { expectWrite, pluginRoots } from "./write-fixture.ts"
import type { Roots } from "./write-fixture.ts"

describe("write builders through the plugin pipeline", () => {
  it("softDelete stamps the flag and guards against a concurrent restore", () => {
    expectWrite(
      (w) => w.softDelete("users").where(({ users }) => users.id.eq(1)),
      {
        pg: [
          'UPDATE "users" SET "deleted_at" = CURRENT_TIMESTAMP WHERE (("id" = $1) AND ("deleted_at" IS NULL))',
          [1],
        ],
        mysql: [
          "UPDATE `users` SET `deleted_at` = CURRENT_TIMESTAMP WHERE ((`id` = ?) AND (`deleted_at` IS NULL))",
          [1],
        ],
        sqlite: [
          'UPDATE "users" SET "deleted_at" = CURRENT_TIMESTAMP WHERE (("id" = ?) AND ("deleted_at" IS NULL))',
          [1],
        ],
        mssql: [
          "UPDATE [users] SET [deleted_at] = CURRENT_TIMESTAMP WHERE (([id] = @p0) AND ([deleted_at] IS NULL))",
          [1],
        ],
      },
      pluginRoots.softDelete,
    )
  })

  it("softDelete returns the rows it marked", () => {
    expectWrite(
      (w) =>
        w
          .softDelete("users")
          .where(({ users }) => users.id.eq(1))
          .returning("id"),
      {
        pg: [
          'UPDATE "users" SET "deleted_at" = CURRENT_TIMESTAMP WHERE (("id" = $1) AND ("deleted_at" IS NULL)) RETURNING "id"',
          [1],
        ],
        mysql: { throws: "RETURNING on UPDATE is not supported in mysql" },
        sqlite: [
          'UPDATE "users" SET "deleted_at" = CURRENT_TIMESTAMP WHERE (("id" = ?) AND ("deleted_at" IS NULL)) RETURNING "id"',
          [1],
        ],
        mssql: [
          "UPDATE [users] SET [deleted_at] = CURRENT_TIMESTAMP OUTPUT INSERTED.[id] WHERE (([id] = @p0) AND ([deleted_at] IS NULL))",
          [1],
        ],
      },
      pluginRoots.softDelete,
    )
  })

  it("softDelete returningAll", () => {
    expectWrite(
      (w) =>
        w
          .softDelete("users")
          .where(({ users }) => users.id.eq(1))
          .returningAll(),
      {
        pg: [
          'UPDATE "users" SET "deleted_at" = CURRENT_TIMESTAMP WHERE (("id" = $1) AND ("deleted_at" IS NULL)) RETURNING *',
          [1],
        ],
        mysql: { throws: "RETURNING on UPDATE is not supported in mysql" },
        sqlite: [
          'UPDATE "users" SET "deleted_at" = CURRENT_TIMESTAMP WHERE (("id" = ?) AND ("deleted_at" IS NULL)) RETURNING *',
          [1],
        ],
        mssql: [
          "UPDATE [users] SET [deleted_at] = CURRENT_TIMESTAMP OUTPUT INSERTED.* WHERE (([id] = @p0) AND ([deleted_at] IS NULL))",
          [1],
        ],
      },
      pluginRoots.softDelete,
    )
  })

  it("softDelete where twice ANDs, the guard stays last", () => {
    expectWrite(
      (w) =>
        w
          .softDelete("users")
          .where(({ users }) => users.id.eq(1))
          .where(({ users }) => users.age.gt(18)),
      {
        pg: [
          'UPDATE "users" SET "deleted_at" = CURRENT_TIMESTAMP WHERE ((("id" = $1) AND ("age" > $2)) AND ("deleted_at" IS NULL))',
          [1, 18],
        ],
        mysql: [
          "UPDATE `users` SET `deleted_at` = CURRENT_TIMESTAMP WHERE (((`id` = ?) AND (`age` > ?)) AND (`deleted_at` IS NULL))",
          [1, 18],
        ],
        sqlite: [
          'UPDATE "users" SET "deleted_at" = CURRENT_TIMESTAMP WHERE ((("id" = ?) AND ("age" > ?)) AND ("deleted_at" IS NULL))',
          [1, 18],
        ],
        mssql: [
          "UPDATE [users] SET [deleted_at] = CURRENT_TIMESTAMP WHERE ((([id] = @p0) AND ([age] > @p1)) AND ([deleted_at] IS NULL))",
          [1, 18],
        ],
      },
      pluginRoots.softDelete,
    )
  })

  it("softDelete and restore without a where need allRows", () => {
    for (const build of [
      (w: Roots["pg"]) => w.softDelete("users"),
      (w: Roots["pg"]) => w.restore("users"),
    ]) {
      expectWrite(
        build,
        {
          pg: { throws: 'UPDATE "users" has no WHERE after compilation' },
          mysql: { throws: "UPDATE `users` has no WHERE after compilation" },
          sqlite: { throws: 'UPDATE "users" has no WHERE after compilation' },
          mssql: { throws: "UPDATE [users] has no WHERE after compilation" },
        },
        pluginRoots.softDelete,
      )
    }
  })

  it("softDelete with allRows marks every live row", () => {
    expectWrite(
      (w) => w.softDelete("users").allRows(),
      {
        pg: ['UPDATE "users" SET "deleted_at" = CURRENT_TIMESTAMP WHERE ("deleted_at" IS NULL)'],
        mysql: ["UPDATE `users` SET `deleted_at` = CURRENT_TIMESTAMP WHERE (`deleted_at` IS NULL)"],
        sqlite: [
          'UPDATE "users" SET "deleted_at" = CURRENT_TIMESTAMP WHERE ("deleted_at" IS NULL)',
        ],
        mssql: ["UPDATE [users] SET [deleted_at] = CURRENT_TIMESTAMP WHERE ([deleted_at] IS NULL)"],
      },
      pluginRoots.softDelete,
    )
  })

  it("restore clears the flag on deleted rows only", () => {
    expectWrite(
      (w) => w.restore("users").where(({ users }) => users.id.eq(1)),
      {
        pg: [
          'UPDATE "users" SET "deleted_at" = NULL WHERE (("id" = $1) AND ("deleted_at" IS NOT NULL))',
          [1],
        ],
        mysql: [
          "UPDATE `users` SET `deleted_at` = NULL WHERE ((`id` = ?) AND (`deleted_at` IS NOT NULL))",
          [1],
        ],
        sqlite: [
          'UPDATE "users" SET "deleted_at" = NULL WHERE (("id" = ?) AND ("deleted_at" IS NOT NULL))',
          [1],
        ],
        mssql: [
          "UPDATE [users] SET [deleted_at] = NULL WHERE (([id] = @p0) AND ([deleted_at] IS NOT NULL))",
          [1],
        ],
      },
      pluginRoots.softDelete,
    )
  })

  it("restore returning", () => {
    expectWrite(
      (w) =>
        w
          .restore("users")
          .where(({ users }) => users.id.eq(1))
          .returning("id", "name"),
      {
        pg: [
          'UPDATE "users" SET "deleted_at" = NULL WHERE (("id" = $1) AND ("deleted_at" IS NOT NULL)) RETURNING "id", "name"',
          [1],
        ],
        mysql: { throws: "RETURNING on UPDATE is not supported in mysql" },
        sqlite: [
          'UPDATE "users" SET "deleted_at" = NULL WHERE (("id" = ?) AND ("deleted_at" IS NOT NULL)) RETURNING "id", "name"',
          [1],
        ],
        mssql: [
          "UPDATE [users] SET [deleted_at] = NULL OUTPUT INSERTED.[id], INSERTED.[name] WHERE (([id] = @p0) AND ([deleted_at] IS NOT NULL))",
          [1],
        ],
      },
      pluginRoots.softDelete,
    )
  })

  it("a boolean flag", () => {
    expectWrite(
      (w) => w.softDelete("users").where(({ users }) => users.id.eq(1)),
      {
        pg: ['UPDATE "users" SET "active" = TRUE WHERE (("id" = $1) AND ("active" = FALSE))', [1]],
        mysql: [
          "UPDATE `users` SET `active` = TRUE WHERE ((`id` = ?) AND (`active` = FALSE))",
          [1],
        ],
        sqlite: [
          'UPDATE "users" SET "active" = TRUE WHERE (("id" = ?) AND ("active" = FALSE))',
          [1],
        ],
        mssql: ["UPDATE [users] SET [active] = 1 WHERE (([id] = @p0) AND ([active] = 0))", [1]],
      },
      pluginRoots.softDeleteFlag,
    )
  })

  it("restore with a boolean flag", () => {
    expectWrite(
      (w) => w.restore("users").where(({ users }) => users.id.eq(1)),
      {
        pg: ['UPDATE "users" SET "active" = FALSE WHERE (("id" = $1) AND ("active" = TRUE))', [1]],
        mysql: [
          "UPDATE `users` SET `active` = FALSE WHERE ((`id` = ?) AND (`active` = TRUE))",
          [1],
        ],
        sqlite: [
          'UPDATE "users" SET "active" = FALSE WHERE (("id" = ?) AND ("active" = TRUE))',
          [1],
        ],
        mssql: ["UPDATE [users] SET [active] = 0 WHERE (([id] = @p0) AND ([active] = 1))", [1]],
      },
      pluginRoots.softDeleteFlag,
    )
  })

  it("softDelete needs the plugin", () => {
    expectWrite(
      (w) => w.softDelete("users"),
      {
        pg: { throws: "softDelete()/restore() requires the softDelete plugin to be registered" },
        mysql: { throws: "softDelete()/restore() requires the softDelete plugin to be registered" },
        sqlite: {
          throws: "softDelete()/restore() requires the softDelete plugin to be registered",
        },
        mssql: { throws: "softDelete()/restore() requires the softDelete plugin to be registered" },
      },
      pluginRoots.none,
    )
  })

  it("restore needs the plugin", () => {
    expectWrite(
      (w) => w.restore("users"),
      {
        pg: { throws: "softDelete()/restore() requires the softDelete plugin to be registered" },
        mysql: { throws: "softDelete()/restore() requires the softDelete plugin to be registered" },
        sqlite: {
          throws: "softDelete()/restore() requires the softDelete plugin to be registered",
        },
        mssql: { throws: "softDelete()/restore() requires the softDelete plugin to be registered" },
      },
      pluginRoots.none,
    )
  })

  it("softDelete needs the table to be configured", () => {
    expectWrite(
      (w) => w.softDelete("users"),
      {
        pg: { throws: 'Table "users" is not configured for soft-delete.' },
        mysql: { throws: 'Table "users" is not configured for soft-delete.' },
        sqlite: { throws: 'Table "users" is not configured for soft-delete.' },
        mssql: { throws: 'Table "users" is not configured for soft-delete.' },
      },
      pluginRoots.softDeleteOther,
    )
  })

  it("an update on a soft-deleted table skips deleted rows", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .set({ name: "Bea" })
          .where(({ users }) => users.id.eq(1)),
      {
        pg: [
          'UPDATE "users" SET "name" = $1 WHERE (("id" = $2) AND ("deleted_at" IS NULL))',
          ["Bea", 1],
        ],
        mysql: [
          "UPDATE `users` SET `name` = ? WHERE ((`id` = ?) AND (`deleted_at` IS NULL))",
          ["Bea", 1],
        ],
        sqlite: [
          'UPDATE "users" SET "name" = ? WHERE (("id" = ?) AND ("deleted_at" IS NULL))',
          ["Bea", 1],
        ],
        mssql: [
          "UPDATE [users] SET [name] = @p0 WHERE (([id] = @p1) AND ([deleted_at] IS NULL))",
          ["Bea", 1],
        ],
      },
      pluginRoots.softDelete,
    )
  })

  it("update includeDeleted bypasses the filter", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .set({ name: "Bea" })
          .where(({ users }) => users.id.eq(1))
          .includeDeleted(),
      {
        pg: ['UPDATE "users" SET "name" = $1 WHERE ("id" = $2)', ["Bea", 1]],
        mysql: ["UPDATE `users` SET `name` = ? WHERE (`id` = ?)", ["Bea", 1]],
        sqlite: ['UPDATE "users" SET "name" = ? WHERE ("id" = ?)', ["Bea", 1]],
        mssql: ["UPDATE [users] SET [name] = @p0 WHERE ([id] = @p1)", ["Bea", 1]],
      },
      pluginRoots.softDelete,
    )
  })

  it("update onlyDeleted targets deleted rows", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .set({ name: "Bea" })
          .where(({ users }) => users.id.eq(1))
          .onlyDeleted(),
      {
        pg: [
          'UPDATE "users" SET "name" = $1 WHERE (("id" = $2) AND ("deleted_at" IS NOT NULL))',
          ["Bea", 1],
        ],
        mysql: [
          "UPDATE `users` SET `name` = ? WHERE ((`id` = ?) AND (`deleted_at` IS NOT NULL))",
          ["Bea", 1],
        ],
        sqlite: [
          'UPDATE "users" SET "name" = ? WHERE (("id" = ?) AND ("deleted_at" IS NOT NULL))',
          ["Bea", 1],
        ],
        mssql: [
          "UPDATE [users] SET [name] = @p0 WHERE (([id] = @p1) AND ([deleted_at] IS NOT NULL))",
          ["Bea", 1],
        ],
      },
      pluginRoots.softDelete,
    )
  })

  it("multiTenant scopes an insert whose tenant matches", () => {
    expectWrite(
      (w) => w.insertInto("users").values({ name: "Ann", age: 30, tenant_id: 1 }),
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
      pluginRoots.tenant,
    )
  })

  it("multiTenant refuses an insert for another tenant", () => {
    expectWrite(
      (w) => w.insertInto("users").values({ name: "Ann", age: 30, tenant_id: 2 }),
      {
        pg: { throws: 'multiTenant: cannot scope "users" — it writes tenant_id with something' },
        mysql: { throws: 'multiTenant: cannot scope "users" — it writes tenant_id with something' },
        sqlite: {
          throws: 'multiTenant: cannot scope "users" — it writes tenant_id with something',
        },
        mssql: { throws: 'multiTenant: cannot scope "users" — it writes tenant_id with something' },
      },
      pluginRoots.tenant,
    )
  })

  it("multiTenant fills the column of rows that omit it", () => {
    expectWrite(
      (w) => w.insertInto("users").values({ name: "Ann", age: 30 } as never),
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
      pluginRoots.tenant,
    )
  })

  it("multiTenant scopes an update", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .set({ name: "Bea" })
          .where(({ users }) => users.id.eq(1)),
      {
        pg: [
          'UPDATE "users" SET "name" = $1 WHERE (("id" = $2) AND ("tenant_id" = $3))',
          ["Bea", 1, 1],
        ],
        mysql: [
          "UPDATE `users` SET `name` = ? WHERE ((`id` = ?) AND (`tenant_id` = ?))",
          ["Bea", 1, 1],
        ],
        sqlite: [
          'UPDATE "users" SET "name" = ? WHERE (("id" = ?) AND ("tenant_id" = ?))',
          ["Bea", 1, 1],
        ],
        mssql: [
          "UPDATE [users] SET [name] = @p0 WHERE (([id] = @p1) AND ([tenant_id] = @p2))",
          ["Bea", 1, 1],
        ],
      },
      pluginRoots.tenant,
    )
  })

  it("multiTenant scopes a delete", () => {
    expectWrite(
      (w) => w.deleteFrom("users").where(({ users }) => users.id.eq(1)),
      {
        pg: ['DELETE FROM "users" WHERE (("id" = $1) AND ("tenant_id" = $2))', [1, 1]],
        mysql: ["DELETE FROM `users` WHERE ((`id` = ?) AND (`tenant_id` = ?))", [1, 1]],
        sqlite: ['DELETE FROM "users" WHERE (("id" = ?) AND ("tenant_id" = ?))', [1, 1]],
        mssql: ["DELETE FROM [users] WHERE (([id] = @p0) AND ([tenant_id] = @p1))", [1, 1]],
      },
      pluginRoots.tenant,
    )
  })

  it("multiTenant scopes both tables of a USING delete", () => {
    expectWrite(
      (w) =>
        w
          .deleteFrom("users")
          .using("posts", "p")
          .where(({ users, p }) => p.user_id.eq(users.id)),
      {
        pg: [
          'DELETE FROM "users" USING "posts" AS "p" WHERE ((("p"."user_id" = "users"."id") AND ("users"."tenant_id" = $1)) AND ("p"."tenant_id" = $2))',
          [1, 1],
        ],
        mysql: [
          "DELETE `users` FROM `users` CROSS JOIN `posts` AS `p` WHERE (((`p`.`user_id` = `users`.`id`) AND (`users`.`tenant_id` = ?)) AND (`p`.`tenant_id` = ?))",
          [1, 1],
        ],
        sqlite: [
          'DELETE FROM "users" WHERE EXISTS (SELECT 1 FROM "posts" AS "p" WHERE ((("p"."user_id" = "users"."id") AND ("users"."tenant_id" = ?)) AND ("p"."tenant_id" = ?)))',
          [1, 1],
        ],
        mssql: [
          "DELETE [users] FROM [users] CROSS JOIN [posts] AS [p] WHERE ((([p].[user_id] = [users].[id]) AND ([users].[tenant_id] = @p0)) AND ([p].[tenant_id] = @p1))",
          [1, 1],
        ],
      },
      pluginRoots.tenant,
    )
  })

  it("multiTenant scopes the target of a MERGE", () => {
    expectWrite(
      (w) =>
        w
          .mergeInto("users")
          .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
          .whenMatched()
          .delete(),
      {
        pg: [
          'MERGE INTO "users" USING "staging" AS "s" ON (("s"."email" = "users"."email") AND ("users"."tenant_id" = $1)) WHEN MATCHED THEN DELETE',
          [1],
        ],
        mysql: { throws: "MERGE INTO (use INSERT ... ON DUPLICATE KEY UPDATE on MySQL) is not su" },
        sqlite: {
          throws: "MERGE INTO (use INSERT ... ON CONFLICT DO UPDATE on SQLite) is not sup",
        },
        mssql: [
          "MERGE INTO [users] USING [staging] AS [s] ON (([s].[email] = [users].[email]) AND ([users].[tenant_id] = @p0)) WHEN MATCHED THEN DELETE;",
          [1],
        ],
      },
      pluginRoots.tenant,
    )
  })

  it("multiTenant scopes an upsert", () => {
    expectWrite(
      (w) =>
        w
          .insertInto("users")
          .values({ name: "Ann", age: 30, tenant_id: 1 })
          .onConflict(["id"])
          .doUpdate(({ excluded }) => ({ name: excluded.name })),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES ($1, $2, $3) ON CONFLICT ("id") DO UPDATE SET "name" = "excluded"."name" WHERE ("users"."tenant_id" = $4)',
          ["Ann", 30, 1, 1],
        ],
        mysql: [
          "INSERT INTO `users` (`name`, `age`, `tenant_id`) VALUES (?, ?, ?) AS `new` ON DUPLICATE KEY UPDATE `name` = CASE WHEN (`users`.`tenant_id` = ?) THEN `new`.`name` ELSE `users`.`name` END",
          ["Ann", 30, 1, 1],
        ],
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id") VALUES (?, ?, ?) ON CONFLICT ("id") DO UPDATE SET "name" = "excluded"."name" WHERE ("users"."tenant_id" = ?)',
          ["Ann", 30, 1, 1],
        ],
        mssql: {
          throws:
            "onConflict([id]) without a value for id (the MERGE matches on the inserted values) is not supported in mssql",
        },
      },
      pluginRoots.tenant,
    )
  })

  it("audit stamps an insert", () => {
    expectWrite(
      (w) => w.insertInto("users").values({ name: "Ann", age: 30, tenant_id: 1 }),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id", "created_at", "updated_at") VALUES ($1, $2, $3, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
          ["Ann", 30, 1],
        ],
        mysql: [
          "INSERT INTO `users` (`name`, `age`, `tenant_id`, `created_at`, `updated_at`) VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
          ["Ann", 30, 1],
        ],
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id", "created_at", "updated_at") VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
          ["Ann", 30, 1],
        ],
        mssql: [
          "INSERT INTO [users] ([name], [age], [tenant_id], [created_at], [updated_at]) VALUES (@p0, @p1, @p2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
          ["Ann", 30, 1],
        ],
      },
      pluginRoots.audit,
    )
  })

  it("audit stamps an update", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .set({ name: "Bea" })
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
      pluginRoots.audit,
    )
  })

  it("audit stamps the update of an upsert", () => {
    expectWrite(
      (w) =>
        w
          .insertInto("users")
          .values({ name: "Ann", age: 30, tenant_id: 1 })
          .onConflict(["id"])
          .doUpdate(({ excluded }) => ({ name: excluded.name })),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id", "created_at", "updated_at") VALUES ($1, $2, $3, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) ON CONFLICT ("id") DO UPDATE SET "name" = "excluded"."name"',
          ["Ann", 30, 1],
        ],
        mysql: [
          "INSERT INTO `users` (`name`, `age`, `tenant_id`, `created_at`, `updated_at`) VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) AS `new` ON DUPLICATE KEY UPDATE `name` = `new`.`name`",
          ["Ann", 30, 1],
        ],
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id", "created_at", "updated_at") VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) ON CONFLICT ("id") DO UPDATE SET "name" = "excluded"."name"',
          ["Ann", 30, 1],
        ],
        mssql: {
          throws:
            "onConflict([id]) without a value for id (the MERGE matches on the inserted values) is not supported in mssql",
        },
      },
      pluginRoots.audit,
    )
  })

  it("audit stamps a MERGE", () => {
    expectWrite(
      (w) =>
        w
          .mergeInto("users")
          .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
          .whenMatched()
          .update({ name: "Bea" })
          .whenNotMatched()
          .insert({ name: "Ann", age: 30, tenant_id: 1 }),
      {
        pg: [
          'MERGE INTO "users" USING "staging" AS "s" ON ("s"."email" = "users"."email") WHEN MATCHED THEN UPDATE SET "name" = $1, "updated_at" = CURRENT_TIMESTAMP WHEN NOT MATCHED THEN INSERT ("name", "age", "tenant_id", "created_at", "updated_at") VALUES ($2, $3, $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
          ["Bea", "Ann", 30, 1],
        ],
        mysql: { throws: "MERGE INTO (use INSERT ... ON DUPLICATE KEY UPDATE on MySQL) is not su" },
        sqlite: {
          throws: "MERGE INTO (use INSERT ... ON CONFLICT DO UPDATE on SQLite) is not sup",
        },
        mssql: [
          "MERGE INTO [users] USING [staging] AS [s] ON ([s].[email] = [users].[email]) WHEN MATCHED THEN UPDATE SET [name] = @p0, [updated_at] = CURRENT_TIMESTAMP WHEN NOT MATCHED THEN INSERT ([name], [age], [tenant_id], [created_at], [updated_at]) VALUES (@p1, @p2, @p3, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);",
          ["Bea", "Ann", 30, 1],
        ],
      },
      pluginRoots.audit,
    )
  })

  it("optimisticLock guards and bumps the version", () => {
    expectWrite(
      (w) =>
        w
          .update("users")
          .set({ name: "Bea" })
          .where(({ users }) => users.id.eq(1)),
      {
        pg: [
          'UPDATE "users" SET "name" = $1, "version" = ("version" + 1) WHERE (("id" = $2) AND ("version" = $3))',
          ["Bea", 1, 3],
        ],
        mysql: [
          "UPDATE `users` SET `name` = ?, `version` = (`version` + 1) WHERE ((`id` = ?) AND (`version` = ?))",
          ["Bea", 1, 3],
        ],
        sqlite: [
          'UPDATE "users" SET "name" = ?, "version" = ("version" + 1) WHERE (("id" = ?) AND ("version" = ?))',
          ["Bea", 1, 3],
        ],
        mssql: [
          "UPDATE [users] SET [name] = @p0, [version] = ([version] + 1) WHERE (([id] = @p1) AND ([version] = @p2))",
          ["Bea", 1, 3],
        ],
      },
      pluginRoots.lock,
    )
  })

  it("optimisticLock seeds the version on insert", () => {
    expectWrite(
      (w) => w.insertInto("users").values({ name: "Ann", age: 30, tenant_id: 1 }),
      {
        pg: [
          'INSERT INTO "users" ("name", "age", "tenant_id", "version") VALUES ($1, $2, $3, 1)',
          ["Ann", 30, 1],
        ],
        mysql: [
          "INSERT INTO `users` (`name`, `age`, `tenant_id`, `version`) VALUES (?, ?, ?, 1)",
          ["Ann", 30, 1],
        ],
        sqlite: [
          'INSERT INTO "users" ("name", "age", "tenant_id", "version") VALUES (?, ?, ?, 1)',
          ["Ann", 30, 1],
        ],
        mssql: [
          "INSERT INTO [users] ([name], [age], [tenant_id], [version]) VALUES (@p0, @p1, @p2, 1)",
          ["Ann", 30, 1],
        ],
      },
      pluginRoots.lock,
    )
  })
})

describe("softDelete builder", () => {
  it("builds an UPDATE node that the plugin leaves alone", () => {
    const node = pluginRoots.softDelete.pg
      .softDelete("users")
      .where(({ users }) => users.id.eq(1))
      .build()
    expect(node.type).toBe("update")
    expect(node.flags).toBe(QueryFlags.SoftDeleteApplied)
    expect(node.softDeleteMode).toBeUndefined()
    expect(Object.isFrozen(node)).toBe(true)
  })

  it("restore bypasses the automatic filter", () => {
    const node = pluginRoots.softDelete.pg
      .restore("users")
      .where(({ users }) => users.id.eq(1))
      .build()
    expect(node.softDeleteMode).toBe("include")
  })

  it("is immutable", () => {
    const base = pluginRoots.softDelete.pg.softDelete("users")
    const filtered = base.where(({ users }) => users.id.eq(1))
    expect(base.allRows().toSQL().params).toEqual([])
    expect(filtered.toSQL().params).toEqual([1])
  })
})
