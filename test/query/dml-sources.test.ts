import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { describe, expect, expectTypeOf, it } from "vitest"

import { col, eq } from "../../src/ast/expression.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import { ConflictingClausesError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { caslAuthz, multiTenant, softDelete, withSchema } from "../../src/plugin/factories.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { MssqlPrinter } from "../../src/printer/mssql.ts"
import { MysqlPrinter } from "../../src/printer/mysql.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { column } from "../../src/query/expression.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"
import { updateNode } from "../helpers/nodes.ts"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), name: text(), org_id: integer(), total: integer() },
    orders: {
      id: serial().primaryKey(),
      user_id: integer().notNull(),
      amount: integer().notNull(),
      org_id: integer(),
      deleted_at: timestamp(),
    },
    codes: { code: text().notNull(), org_id: integer() },
  },
})
const dialects = {
  pg: pgDialect(),
  mysql: mysqlDialect(),
  sqlite: sqliteDialect(),
  mssql: mssqlDialect(),
} as unknown as Record<SQLDialect, Dialect<"pg">>
const make = (name: SQLDialect, plugins: SumakPlugin[] = []) =>
  sumak({ dialect: dialects[name], schema, plugins })
type Db = ReturnType<typeof make>

const each = (
  build: (db: Db) => { toSQL(): { sql: string; params: readonly unknown[] } },
  want: Record<SQLDialect, string>,
  params: readonly unknown[],
  plugins?: () => SumakPlugin[],
) => {
  for (const name of ["pg", "mysql", "sqlite", "mssql"] as const) {
    const got = build(make(name, plugins?.())).toSQL()
    expect(got.sql, name).toBe(want[name])
    expect(got.params, name).toEqual(params)
  }
}

const rows: [{ id: number; name: string }] = [{ id: 1, name: "Ada" }]
const totals = (db: Db) =>
  db
    .selectFrom("orders")
    .select("user_id")
    .select(({ orders }) => ({ paid: orders.amount.add(0) }))
    .as("agg")

describe("UPDATE from other sources", () => {
  it("db.values()", () => {
    each(
      (db) =>
        db
          .update("users")
          .from(db.values("v", rows))
          .set(({ v }) => ({ name: v.name }))
          .where(({ users, v }) => users.id.eq(v.id)),
      {
        pg: 'UPDATE "users" SET "name" = "v"."name" FROM (VALUES ($1, $2)) AS "v" ("id", "name") WHERE ("users"."id" = "v"."id")',
        mysql:
          "UPDATE `users` CROSS JOIN (VALUES ROW(?, ?)) AS `v` (`id`, `name`) SET `users`.`name` = `v`.`name` WHERE (`users`.`id` = `v`.`id`)",
        sqlite:
          'UPDATE "users" SET "name" = "v"."name" FROM (SELECT column1 AS "id", column2 AS "name" FROM (VALUES (?, ?))) AS "v" WHERE ("users"."id" = "v"."id")',
        mssql:
          "UPDATE [users] SET [name] = [v].[name] FROM (VALUES (@p0, @p1)) AS [v] ([id], [name]) WHERE ([users].[id] = [v].[id])",
      },
      [1, "Ada"],
    )
  })

  it("a query and a table", () => {
    each(
      (db) =>
        db
          .update("users")
          .from(totals(db))
          .from("codes", "c")
          .set(({ agg }) => ({ total: agg.paid }))
          .where(({ users, agg, c }) => users.id.eq(agg.user_id).and(c.org_id.eq(users.org_id))),
      {
        pg: 'UPDATE "users" SET "total" = "agg"."paid" FROM (SELECT "user_id", ("amount" + $1) AS "paid" FROM "orders") AS "agg", "codes" AS "c" WHERE (("users"."id" = "agg"."user_id") AND ("c"."org_id" = "users"."org_id"))',
        mysql:
          "UPDATE `users` CROSS JOIN (SELECT `user_id`, (`amount` + ?) AS `paid` FROM `orders`) AS `agg` CROSS JOIN `codes` AS `c` SET `users`.`total` = `agg`.`paid` WHERE ((`users`.`id` = `agg`.`user_id`) AND (`c`.`org_id` = `users`.`org_id`))",
        sqlite:
          'UPDATE "users" SET "total" = "agg"."paid" FROM (SELECT "user_id", ("amount" + ?) AS "paid" FROM "orders") AS "agg", "codes" AS "c" WHERE (("users"."id" = "agg"."user_id") AND ("c"."org_id" = "users"."org_id"))',
        mssql:
          "UPDATE [users] SET [total] = [agg].[paid] FROM (SELECT [user_id], ([amount] + @p0) AS [paid] FROM [orders]) AS [agg], [codes] AS [c] WHERE (([users].[id] = [agg].[user_id]) AND ([c].[org_id] = [users].[org_id]))",
      },
      [0],
    )
  })

  it("the target again under another name", () => {
    each(
      (db) =>
        db
          .update("users")
          .from("users", "u2")
          .set(({ u2 }) => ({ total: u2.total }))
          .where(({ users, u2 }) => u2.id.eq(users.org_id)),
      {
        pg: 'UPDATE "users" SET "total" = "u2"."total" FROM "users" AS "u2" WHERE ("u2"."id" = "users"."org_id")',
        mysql:
          "UPDATE `users` CROSS JOIN `users` AS `u2` SET `users`.`total` = `u2`.`total` WHERE (`u2`.`id` = `users`.`org_id`)",
        sqlite:
          'UPDATE "users" SET "total" = "u2"."total" FROM "users" AS "u2" WHERE ("u2"."id" = "users"."org_id")',
        mssql:
          "UPDATE [users] SET [total] = [u2].[total] FROM [users], [users] AS [u2] WHERE ([u2].[id] = [users].[org_id])",
      },
      [],
    )
  })

  it("an aliased target of a hand-built node", () => {
    const node = {
      ...updateNode("users"),
      table: { type: "table_ref" as const, name: "users", alias: "u" },
      from: { type: "table_ref" as const, name: "orders", alias: "o" },
      set: [{ column: "total", value: col("amount", "o") }],
      where: eq(col("user_id", "o"), col("id", "u")),
    }
    expect(new PgPrinter().print(node).sql).toBe(
      'UPDATE "users" AS "u" SET "total" = "o"."amount" FROM "orders" AS "o" WHERE ("o"."user_id" = "u"."id")',
    )
    expect(new MysqlPrinter().print(node).sql).toBe(
      "UPDATE `users` AS `u` CROSS JOIN `orders` AS `o` SET `u`.`total` = `o`.`amount` WHERE (`o`.`user_id` = `u`.`id`)",
    )
    expect(new MssqlPrinter().print(node).sql).toBe(
      "UPDATE [u] SET [total] = [o].[amount] FROM [users] AS [u], [orders] AS [o] WHERE ([o].[user_id] = [u].[id])",
    )
  })

  it("a source and a further join keep their order", () => {
    each(
      (db) =>
        db
          .update("users")
          .from("orders", "o")
          .innerJoin("codes", "c", ({ o, c }) => c.org_id.eq(o.org_id))
          .from(db.values("v", [{ id: 1 }]))
          .set(({ c }) => ({ name: c.code }))
          .where(({ users, o, v }) => o.user_id.eq(users.id).and(v.id.eq(users.id))),
      {
        pg: 'UPDATE "users" SET "name" = "c"."code" FROM "orders" AS "o" INNER JOIN "codes" AS "c" ON ("c"."org_id" = "o"."org_id") CROSS JOIN (VALUES ($1)) AS "v" ("id") WHERE (("o"."user_id" = "users"."id") AND ("v"."id" = "users"."id"))',
        mysql:
          "UPDATE `users` CROSS JOIN `orders` AS `o` INNER JOIN `codes` AS `c` ON (`c`.`org_id` = `o`.`org_id`) CROSS JOIN (VALUES ROW(?)) AS `v` (`id`) SET `users`.`name` = `c`.`code` WHERE ((`o`.`user_id` = `users`.`id`) AND (`v`.`id` = `users`.`id`))",
        sqlite:
          'UPDATE "users" SET "name" = "c"."code" FROM "orders" AS "o" INNER JOIN "codes" AS "c" ON ("c"."org_id" = "o"."org_id") CROSS JOIN (SELECT column1 AS "id" FROM (VALUES (?))) AS "v" WHERE (("o"."user_id" = "users"."id") AND ("v"."id" = "users"."id"))',
        mssql:
          "UPDATE [users] SET [name] = [c].[code] FROM [orders] AS [o] INNER JOIN [codes] AS [c] ON ([c].[org_id] = [o].[org_id]) CROSS JOIN (VALUES (@p0)) AS [v] ([id]) WHERE (([o].[user_id] = [users].[id]) AND ([v].[id] = [users].[id]))",
      },
      [1],
    )
  })

  it("ORDER BY and LIMIT are refused next to a source", () => {
    for (const name of ["pg", "mysql", "sqlite", "mssql"] as const) {
      const q = make(name)
        .update("users")
        .from("orders")
        .set({ total: 1 })
        .where(({ users, orders }) => orders.user_id.eq(users.id))
        .limit(1)
      expect(() => q.toSQL(), name).toThrow(ConflictingClausesError)
    }
  })

  it("the columns of a source are typed in set() and where()", () => {
    const db = make("pg")
    const q = db.update("users").from(db.values("v", rows)).from(totals(db))
    q.set(({ v, agg }) => {
      expectTypeOf<(typeof v.id)["__type"]>().toEqualTypeOf<number>()
      expectTypeOf<(typeof v.name)["__type"]>().toEqualTypeOf<string>()
      expectTypeOf<(typeof agg.user_id)["__type"]>().toEqualTypeOf<number>()
      return { name: v.name, total: agg.paid }
    })
    const bad = () => {
      // @ts-expect-error v has no such column
      q.where(({ v }) => v.missing.eq(1))
      // @ts-expect-error agg is already a source
      q.from(totals(db))
      // @ts-expect-error a number does not fit a text column
      q.set(({ v }) => ({ name: v.id }))
    }
    expect(bad).toBeTypeOf("function")
  })

  it("a returned source column names its table, and SQLite refuses it", () => {
    const update = (name: SQLDialect) => {
      const q = make(name)
        .update("users")
        .from("codes")
        .set({ total: 1 })
        .where(({ users, codes }) => codes.org_id.eq(users.org_id))
      return (q as unknown as { returning(...names: string[]): typeof q })
        .returning("id", "org_id", "code")
        .toSQL().sql
    }
    expect(update("pg")).toBe(
      'UPDATE "users" SET "total" = $1 FROM "codes" WHERE ("codes"."org_id" = "users"."org_id") RETURNING "id", "users"."org_id", "codes"."code"',
    )
    expect(update("mssql")).toBe(
      "UPDATE [users] SET [total] = @p0 OUTPUT INSERTED.[id], INSERTED.[org_id], [codes].[code] FROM [codes] WHERE ([codes].[org_id] = [users].[org_id])",
    )
    expect(() => update("sqlite")).toThrow('RETURNING a column of "codes"')
  })
})

describe("DELETE with other sources", () => {
  it("db.values() and a table", () => {
    each(
      (db) =>
        db
          .deleteFrom("users")
          .using(db.values("v", [{ id: 1 }]))
          .using("orders", "o")
          .where(({ users, v, o }) => users.id.eq(v.id).and(o.user_id.eq(users.id))),
      {
        pg: 'DELETE FROM "users" USING (VALUES ($1)) AS "v" ("id"), "orders" AS "o" WHERE (("users"."id" = "v"."id") AND ("o"."user_id" = "users"."id"))',
        mysql:
          "DELETE `users` FROM `users` CROSS JOIN (VALUES ROW(?)) AS `v` (`id`) CROSS JOIN `orders` AS `o` WHERE ((`users`.`id` = `v`.`id`) AND (`o`.`user_id` = `users`.`id`))",
        sqlite:
          'DELETE FROM "users" WHERE EXISTS (SELECT 1 FROM (SELECT column1 AS "id" FROM (VALUES (?))) AS "v", "orders" AS "o" WHERE (("users"."id" = "v"."id") AND ("o"."user_id" = "users"."id")))',
        mssql:
          "DELETE [users] FROM [users] CROSS JOIN (VALUES (@p0)) AS [v] ([id]) CROSS JOIN [orders] AS [o] WHERE (([users].[id] = [v].[id]) AND ([o].[user_id] = [users].[id]))",
      },
      [1],
    )
  })

  it("a query", () => {
    each(
      (db) =>
        db
          .deleteFrom("users")
          .using(totals(db))
          .where(({ users, agg }) => users.id.eq(agg.user_id)),
      {
        pg: 'DELETE FROM "users" USING (SELECT "user_id", ("amount" + $1) AS "paid" FROM "orders") AS "agg" WHERE ("users"."id" = "agg"."user_id")',
        mysql:
          "DELETE `users` FROM `users` CROSS JOIN (SELECT `user_id`, (`amount` + ?) AS `paid` FROM `orders`) AS `agg` WHERE (`users`.`id` = `agg`.`user_id`)",
        sqlite:
          'DELETE FROM "users" WHERE EXISTS (SELECT 1 FROM (SELECT "user_id", ("amount" + ?) AS "paid" FROM "orders") AS "agg" WHERE ("users"."id" = "agg"."user_id"))',
        mssql:
          "DELETE [users] FROM [users] CROSS JOIN (SELECT [user_id], ([amount] + @p0) AS [paid] FROM [orders]) AS [agg] WHERE ([users].[id] = [agg].[user_id])",
      },
      [0],
    )
  })

  it("a raw condition keeps its meaning where the join moves", () => {
    const run = (name: SQLDialect) =>
      make(name)
        .deleteFrom("users")
        .innerJoin("orders", () => sql<boolean>`orders.id = 1 OR orders.id = 2`)
        .where(() => sql<boolean>`users.id = 1 OR users.id = 2`)
        .toSQL().sql
    expect(run("pg")).toBe(
      'DELETE FROM "users" USING "orders" WHERE ((orders.id = 1 OR orders.id = 2) AND (users.id = 1 OR users.id = 2))',
    )
    expect(run("sqlite")).toBe(
      'DELETE FROM "users" WHERE EXISTS (SELECT 1 FROM "orders" WHERE (orders.id = 1 OR orders.id = 2) AND (users.id = 1 OR users.id = 2))',
    )
  })

  it("an unqualified column in a moved condition throws", () => {
    const build = (name: SQLDialect) =>
      make(name)
        .deleteFrom("users")
        .innerJoin("orders", ({ users }) => users.id.eq(column<number>("user_id")))
        .where(({ orders }) => orders.amount.eq(0))
    expect(() => build("pg").toSQL()).toThrow('"user_id" has no table')
    expect(() => build("sqlite").toSQL()).toThrow('"user_id" has no table')
    expect(build("mssql").toSQL().sql).toContain("INNER JOIN [orders]")
    const where = make("sqlite")
      .deleteFrom("users")
      .using("orders")
      .where(({ users }) => users.id.eq(column<number>("user_id")))
    expect(() => where.toSQL()).toThrow('"user_id" has no table')
  })

  it("an outer join throws on pg and sqlite", () => {
    for (const name of ["pg", "sqlite"] as const) {
      const start = make(name).deleteFrom("users") as unknown as {
        leftJoin: ReturnType<Db["deleteFrom"]>["innerJoin"]
      }
      const q = start
        .leftJoin(
          "orders" as never,
          (({ users, orders }: any) => orders.user_id.eq(users.id)) as never,
        )
        .allRows()
      expect(() => q.toSQL(), name).toThrow(UnsupportedDialectFeatureError)
    }
  })
})

describe("plugins cover every source", () => {
  const names = ["pg", "mysql", "sqlite", "mssql"] as const
  const plain = (text: string) => text.replace(/[`[\]]/g, '"')
  const filters = (text: string, column: string) =>
    [...plain(text).matchAll(new RegExp(`"(\\w+)"\\."${column}" (?:=|IS NULL)`, "g"))].map(
      (m) => m[1],
    )
  const tenant = () => [
    multiTenant({ tables: ["users", "orders", "codes"], column: "org_id", tenantId: 7 }),
  ]

  it("multiTenant on UPDATE with a table, a query and a second table", () => {
    for (const name of names) {
      const db = make(name, tenant())
      const q = db
        .update("users")
        .from("codes", "c")
        .from(totals(db))
        .from("orders", "o")
        .set(({ agg }) => ({ total: agg.paid }))
        .where(({ users, agg, o }) => users.id.eq(agg.user_id).and(o.user_id.eq(users.id)))
        .toSQL()
      expect(filters(q.sql, "org_id").sort(), name).toEqual(["c", "o", "users"])
      expect(plain(q.sql), name).toContain('FROM "orders" WHERE ("org_id" = ')
      expect(q.params, name).toEqual([0, 7, 7, 7, 7])
    }
  })

  it("multiTenant on DELETE with two tables and with a join", () => {
    for (const name of names) {
      const two = make(name, tenant())
        .deleteFrom("users")
        .using("codes", "c")
        .using("orders", "o")
        .where(({ users, o }) => o.user_id.eq(users.id))
        .toSQL()
      expect(filters(two.sql, "org_id").sort(), name).toEqual(["c", "o", "users"])
      expect(two.params, name).toEqual([7, 7, 7])
      const join = make(name, tenant())
        .deleteFrom("users")
        .innerJoin("orders", "o", ({ users, o }) => o.user_id.eq(users.id))
        .allRows()
        .toSQL()
      expect(filters(join.sql, "org_id").sort(), name).toEqual(["o", "users"])
      expect(join.params, name).toEqual([7, 7])
    }
  })

  it("caslAuthz filters a further source with its read rule", () => {
    const b = new AbilityBuilder(createMongoAbility)
    b.can("read", "Order", { org_id: 5 })
    const plugin = caslAuthz({ ability: b.build(), subjects: { orders: "Order" } })
    for (const name of names) {
      const q = make(name, [plugin])
        .deleteFrom("users")
        .using("codes", "c")
        .using("orders", "o")
        .where(({ users, o }) => o.user_id.eq(users.id))
        .toSQL()
      expect(filters(q.sql, "org_id"), name).toEqual(["o"])
      expect(q.params, name).toEqual([5])
    }
  })

  it("softDelete filters a further source", () => {
    for (const name of names) {
      const q = make(name, [softDelete({ tables: ["orders"], column: "deleted_at" })])
        .update("users")
        .from("codes", "c")
        .from("orders", "o")
        .set({ total: 0 })
        .where(({ users, o }) => o.user_id.eq(users.id))
        .toSQL()
      expect(filters(q.sql, "deleted_at"), name).toEqual(["o"])
    }
  })

  it("withSchema names a table source and leaves db.values() alone", () => {
    const db = make("pg", [withSchema("app")])
    const q = db
      .update("users")
      .from(db.values("v", rows))
      .from("orders", "o")
      .set(({ v }) => ({ name: v.name }))
      .where(({ users, o, v }) => o.user_id.eq(users.id).and(v.id.eq(users.id)))
      .toSQL()
    expect(q.sql).toContain('UPDATE "app"."users"')
    expect(q.sql).toContain(
      'FROM (VALUES ($1, $2)) AS "v" ("id", "name"), "app"."orders" AS "o" WHERE',
    )
  })
})

it("database names replace the keys in every source, the primary key and the conflict keys", () => {
  const named = defineSchema({
    casing: "snake_case",
    tables: {
      users: { userId: integer().primaryKey(), fullName: text() },
      orders: { orderId: integer().primaryKey(), userId: integer().notNull() },
    },
  })
  const pg = sumak({ dialect: pgDialect(), schema: named })
  const q = pg
    .deleteFrom("users")
    .using(pg.values("v", [{ key: 1 }]))
    .using("orders", "o")
    .where(({ users, o, v }) => o.userId.eq(users.userId).and(v.key.eq(users.userId)))
  expect(q.toSQL().sql).toContain('("o"."user_id" = "users"."user_id")')
  expect(pg.deleteFrom("users").allRows().limit(1).toSQL().sql).toContain(
    'WHERE ("user_id") IN (SELECT "user_id" FROM "sumak_rows")',
  )
  const mssql = sumak({ dialect: mssqlDialect(), schema: named })
  expect(
    mssql.insertInto("users").values({ userId: 1 }).onConflict(["userId"]).doNothing().toSQL().sql,
  ).toContain("ON ([users].[user_id] = [src].[user_id])")
})
