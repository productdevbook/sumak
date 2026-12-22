import { describe, expect, expectTypeOf, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import {
  InvalidArgumentError,
  InvalidQueryError,
  UnknownColumnError,
  UnsupportedDialectFeatureError,
} from "../../src/errors.ts"
import { and, exists, or, relations } from "../../src/index.ts"
import type { Expression } from "../../src/index.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { dbFor, engineNames, schema } from "./json-from-cases.ts"
import type { EngineName } from "./json-from-cases.ts"

const db = dbFor("pg")
const related = relations(schema)
const users = db.selectFrom("users").select("id")

function typeOnly(_check: () => void): void {}

describe("the SQL of a relation filter", () => {
  const conditions: Record<EngineName, string> = {
    pg: 'SELECT "id" FROM "users" WHERE (EXISTS (SELECT 1 FROM "posts" AS "posts_1" WHERE (("posts_1"."userId" = "users"."id") AND ("posts_1"."id" > $1))))',
    mysql:
      "SELECT `id` FROM `users` WHERE (EXISTS (SELECT 1 FROM `posts` AS `posts_1` WHERE ((`posts_1`.`userId` = `users`.`id`) AND (`posts_1`.`id` > ?))))",
    mariadb:
      "SELECT `id` FROM `users` WHERE (EXISTS (SELECT 1 FROM `posts` AS `posts_1` WHERE ((`posts_1`.`userId` = `users`.`id`) AND (`posts_1`.`id` > ?))))",
    sqlite:
      'SELECT "id" FROM "users" WHERE (EXISTS (SELECT 1 FROM "posts" AS "posts_1" WHERE (("posts_1"."userId" = "users"."id") AND ("posts_1"."id" > ?))))',
    mssql:
      "SELECT [id] FROM [users] WHERE (EXISTS (SELECT 1 FROM [posts] AS [posts_1] WHERE (([posts_1].[userId] = [users].[id]) AND ([posts_1].[id] > @p0))))",
  }

  it.each(engineNames)("exists() and notExists() on %s", (engine) => {
    const on = dbFor(engine).selectFrom("users").select("id")
    const some = on.where(({ users: u }) =>
      related.users.posts.exists(u, ({ posts }) => posts.id.gt(100)),
    )
    expect(some.toSQL()).toMatchObject({ sql: conditions[engine], params: [100] })
    const none = on.where(({ users: u }) =>
      related.users.posts.notExists(u, ({ posts }) => posts.id.gt(100)),
    )
    expect(none.toSQL()).toMatchObject({
      sql: conditions[engine].replace("(EXISTS", "(NOT EXISTS"),
      params: [100],
    })
  })

  const orders: Record<EngineName, string> = {
    pg: 'SELECT "id" FROM "users" ORDER BY (SELECT COUNT(*) FROM "posts" AS "posts_1" WHERE ("posts_1"."userId" = "users"."id")) DESC',
    mysql:
      "SELECT `id` FROM `users` ORDER BY (SELECT COUNT(*) FROM `posts` AS `posts_1` WHERE (`posts_1`.`userId` = `users`.`id`)) DESC",
    mariadb:
      "SELECT `id` FROM `users` ORDER BY (SELECT COUNT(*) FROM `posts` AS `posts_1` WHERE (`posts_1`.`userId` = `users`.`id`)) DESC",
    sqlite:
      'SELECT "id" FROM "users" ORDER BY (SELECT COUNT(*) FROM "posts" AS "posts_1" WHERE ("posts_1"."userId" = "users"."id")) DESC',
    mssql:
      "SELECT [id] FROM [users] ORDER BY (SELECT COUNT(*) FROM [posts] AS [posts_1] WHERE ([posts_1].[userId] = [users].[id])) DESC",
  }

  it.each(engineNames)("count() as an order on %s", (engine) => {
    const query = dbFor(engine)
      .selectFrom("users")
      .select("id")
      .orderBy(({ users: u }) => related.users.posts.count(u).desc())
    expect(query.toSQL().sql).toBe(orders[engine])
  })

  it("count() is a value of the select list and of a comparison", () => {
    const { sql, params } = db
      .selectFrom("users")
      .select(({ users: u }) => ({ posts: related.users.posts.count(u) }))
      .where(({ users: u }) =>
        related.users.posts.count(u, ({ posts }) => posts.title.eq("a")).gte(2),
      )
      .toSQL()
    expect(sql).toBe(
      'SELECT (SELECT COUNT(*) FROM "posts" AS "posts_1" WHERE ("posts_1"."userId" = "users"."id")) AS "posts" FROM "users" WHERE ((SELECT COUNT(*) FROM "posts" AS "posts_1" WHERE (("posts_1"."userId" = "users"."id") AND ("posts_1"."title" = $1))) >= $2)',
    )
    expect(params).toEqual(["a", 2])
  })

  it("combines with other conditions", () => {
    const { sql } = users
      .where(({ users: u }) =>
        or(u.name.eq("ann"), related.users.posts.exists(u), related.users.manager.notExists(u)),
      )
      .toSQL()
    expect(sql).toContain('("name" = $1) OR (EXISTS (SELECT 1 FROM "posts" AS "posts_1"')
    expect(sql).toContain('(NOT EXISTS (SELECT 1 FROM "users" AS "manager_1"')
  })

  it("filters an update and a delete", () => {
    expect(
      db
        .update("users")
        .set({ name: "x" })
        .where(({ users: u }) => related.users.posts.notExists(u))
        .toSQL().sql,
    ).toBe(
      'UPDATE "users" SET "name" = $1 WHERE (NOT EXISTS (SELECT 1 FROM "posts" AS "posts_1" WHERE ("posts_1"."userId" = "users"."id")))',
    )
    expect(
      db
        .deleteFrom("users")
        .where(({ users: u }) => related.users.posts.notExists(u))
        .toSQL().sql,
    ).toBe(
      'DELETE FROM "users" WHERE (NOT EXISTS (SELECT 1 FROM "posts" AS "posts_1" WHERE ("posts_1"."userId" = "users"."id")))',
    )
  })

  it("filters the related rows of .with({ relation })", () => {
    const { sql } = users
      .with({
        posts: { select: ["id"], where: ({ posts }) => related.posts.comments.exists(posts) },
      })
      .toSQL()
    expect(sql).toContain(
      'EXISTS (SELECT 1 FROM "comments" AS "comments_1" WHERE ("comments_1"."postId" = "posts"."id"))',
    )
  })
})

describe("the aliases of a relation filter", () => {
  it("gives every level of a self relation its own", () => {
    const { sql } = users
      .where(({ users: u }) =>
        related.users.manager.exists(u, ({ manager }) =>
          related.users.manager.exists(manager, ({ manager: top }) =>
            and(top.name.eq("ann"), top.id.neq(u.id), manager.name.eq("bob")),
          ),
        ),
      )
      .toSQL()
    expect(sql).toContain(
      'FROM "users" AS "manager_1" WHERE (("manager_1"."id" = "users"."managerId")',
    )
    expect(sql).toContain('FROM "users" AS "manager_2" WHERE')
    expect(sql).toContain('("manager_2"."id" = "manager_1"."managerId")')
    expect(sql).toContain('("manager_2"."name" = $1)')
    expect(sql).toContain('("manager_2"."id" != "users"."id")')
    expect(sql).toContain('("manager_1"."name" = $2)')
  })

  it("reads the outer table from a relation that comes back to it", () => {
    const { sql } = users
      .where(({ users: u }) =>
        related.users.posts.exists(u, ({ posts }) =>
          related.posts.author.exists(posts, ({ author }) =>
            related.users.posts.exists(author, ({ posts: other }) =>
              and(other.id.neq(posts.id), other.userId.eq(u.id)),
            ),
          ),
        ),
      )
      .toSQL()
    expect(sql).toContain('("author_1"."id" = "posts_1"."userId")')
    expect(sql).toContain('("posts_2"."userId" = "author_1"."id")')
    expect(sql).toContain('("posts_2"."id" != "posts_1"."id")')
    expect(sql).toContain('("posts_2"."userId" = "users"."id")')
  })

  it("keeps a joined table and a subquery of the same name apart", () => {
    const { sql } = db
      .selectFrom("users")
      .innerJoin("posts", ({ users: u, posts }) => posts.userId.eq(u.id))
      .select(({ posts }) => ({ id: posts.id }))
      .where(({ users: u, posts }) =>
        related.users.posts.exists(u, ({ posts: other }) => other.id.gt(posts.id)),
      )
      .toSQL()
    expect(sql).toContain('("posts_1"."id" > "posts"."id")')
    const nested = users
      .where(({ users: u }) =>
        related.users.posts.exists(u, ({ posts }) =>
          exists(
            db
              .selectFrom("posts")
              .select("id")
              .where(({ posts: other }) => other.title.eq(posts.title)),
          ),
        ),
      )
      .toSQL().sql
    expect(nested).toContain('SELECT "id" FROM "posts" WHERE ("title" = "posts_1"."title")')
  })

  it("passes over a table that has the name", () => {
    const own = defineSchema({
      tables: {
        users: { id: serial().primaryKey() },
        posts: { id: serial().primaryKey(), userId: integer().notNull() },
        Posts_1: { id: serial().primaryKey() },
      },
      relations: ({ many }) => ({ users: { posts: many("posts", { from: "id", to: "userId" }) } }),
    })
    const { sql } = sumak({ dialect: pgDialect(), schema: own })
      .selectFrom("users")
      .select("id")
      .where(({ users: u }) => relations(own).users.posts.exists(u))
      .toSQL()
    expect(sql).toContain('FROM "posts" AS "posts_2"')
  })

  it("refers to the parent by the alias it has in the query", () => {
    const { sql } = db
      .selectFrom("users", "u")
      .select("id")
      .where(({ u }) => related.users.posts.exists(u))
      .toSQL()
    expect(sql).toContain('("posts_1"."userId" = "u"."id")')
  })

  it("starts again after a callback that throws", () => {
    expect(() =>
      users.where(({ users: u }) =>
        related.users.posts.exists(u, () => {
          throw new Error("own")
        }),
      ),
    ).toThrow("own")
    const { sql } = users.where(({ users: u }) => related.users.posts.exists(u)).toSQL()
    expect(sql).toContain('AS "posts_1"')
  })
})

describe("relations over several columns, namespaces and casing", () => {
  const own = defineSchema({
    casing: "snake_case",
    schemas: ["shop"],
    tables: {
      orders: { tenantId: integer().notNull(), orderNo: integer().notNull(), note: text() },
      "shop.lines": {
        id: serial().primaryKey(),
        tenantId: integer().notNull(),
        orderNo: integer().notNull(),
        unitCount: integer().notNull(),
      },
    },
    relations: ({ many }) => ({
      orders: {
        lines: many("shop.lines", {
          from: ["tenantId", "orderNo"],
          to: ["tenantId", "orderNo"],
        }),
      },
    }),
  })

  it("matches every column and writes the database names", () => {
    const { sql } = sumak({ dialect: pgDialect(), schema: own })
      .selectFrom("orders")
      .select("orderNo")
      .where(({ orders }) =>
        relations(own).orders.lines.exists(orders, ({ lines }) => lines.unitCount.gt(1)),
      )
      .toSQL()
    expect(sql).toContain('FROM "shop"."lines" AS "lines_1" WHERE')
    expect(sql).toContain('("lines_1"."tenant_id" = "orders"."tenant_id")')
    expect(sql).toContain('("lines_1"."order_no" = "orders"."order_no")')
    expect(sql).toContain('("lines_1"."unit_count" > $1)')
  })
})

describe("the types of relations()", () => {
  it("knows the tables, their relations and the related columns", () => {
    expectTypeOf(related.users.posts.count).returns.toEqualTypeOf<Expression<number>>()
    expectTypeOf(related.users.posts.exists).returns.toEqualTypeOf<Expression<boolean>>()
    expectTypeOf<keyof typeof related>().toEqualTypeOf<"users" | "posts">()
    expectTypeOf<keyof typeof related.posts>().toEqualTypeOf<"author" | "comments">()
    const counted = db
      .selectFrom("users")
      .select(({ users: u }) => ({ posts: related.users.posts.count(u) }))
    expectTypeOf(counted.many).returns.resolves.toEqualTypeOf<{ posts: number }[]>()
  })

  it("takes the columns of an outer join", () => {
    const query = db
      .selectFrom("posts")
      .leftJoin("users", ({ users: u, posts }) => u.id.eq(posts.userId))
      .select(({ posts }) => ({ id: posts.id }))
      .where(({ users: u }) => related.users.reports.notExists(u))
    expect(query.toSQL().sql).toContain('("reports_1"."managerId" = "users"."id")')
  })

  it("refuses what the schema does not relate", () => {
    typeOnly(() => {
      // @ts-expect-error comments has no relations
      related.comments.exists({})
      // @ts-expect-error not a relation of users
      related.users.nope.exists({})
      // @ts-expect-error the relation starts from users
      db.selectFrom("posts").where(({ posts }) => related.users.posts.exists(posts))
      // @ts-expect-error not a column of posts
      users.where(({ users: u }) => related.users.posts.exists(u, ({ posts }) => posts.name.eq("")))
      // @ts-expect-error not a condition
      users.where(({ users: u }) => related.users.posts.exists(u, ({ posts }) => posts.title))
    })
  })
})

describe("a name the statement gives to something else", () => {
  const others = (on: typeof db) =>
    on
      .selectFrom("comments")
      .select(({ comments }) => ({ id: comments.id, userId: comments.postId }))

  it.each(engineNames)("refuses a CTE with the name of the related table on %s", (engine) => {
    const on = dbFor(engine)
    const read = on
      .with("posts", others(on))
      .selectFrom("users")
      .select("id")
      .where(({ users: u }) => related.users.posts.exists(u))
    expect(() => read.toSQL()).toThrow(InvalidQueryError)
    expect(() => read.toSQL()).toThrow(/a CTE of this statement has that name: rename the CTE/)
    expect(() => read.toCompiled()).toThrow(InvalidQueryError)
  })

  it("refuses it at any depth", () => {
    const nested = users.where(({ users: u }) =>
      related.users.posts.exists(u, ({ posts }) => related.posts.comments.exists(posts)),
    )
    const read = db
      .with("comments", db.selectFrom("posts").select("id"))
      .selectFrom("users")
      .select("id")
      .where(({ users: u }) => u.id.in(nested))
    expect(() => read.toSQL()).toThrow(/the relation "comments" reads the table "comments"/)
  })

  it("reads the table inside the CTE that has its name, where the database does", () => {
    const read = (engine: EngineName) => {
      const on = dbFor(engine)
      const active = on
        .selectFrom("users")
        .select("id")
        .where(({ users: u }) => related.users.posts.exists(u))
      return on.with("posts", active).selectFrom("posts").select("id")
    }
    for (const engine of ["pg", "mysql", "mariadb"] as const) {
      expect(read(engine).toSQL().sql).toContain("EXISTS (SELECT 1 FROM")
    }
    for (const engine of ["sqlite", "mssql"] as const) {
      expect(() => read(engine).toSQL()).toThrow(InvalidQueryError)
    }
  })

  it("refuses a joined table with the alias of the relation", () => {
    const read = db
      .selectFrom("users")
      .innerJoin("posts", "posts_1", ({ users: u, posts_1 }) => posts_1.userId.eq(u.id))
      .select(({ users: u }) => ({ id: u.id }))
      .where(({ users: u, posts_1 }) =>
        related.users.posts.exists(u, ({ posts }) => posts.id.gt(posts_1.id)),
      )
    expect(() => read.toSQL()).toThrow(InvalidQueryError)
    expect(() => read.toSQL()).toThrow(/the alias "posts_1" .* use another alias/)
  })

  it("refuses a subquery in the callback with the alias of the relation", () => {
    const read = users.where(({ users: u }) =>
      related.users.posts.exists(u, ({ posts }) =>
        exists(
          db
            .selectFrom("comments", "posts_1")
            .select("id")
            .where(({ posts_1 }) => posts_1.postId.eq(posts.id)),
        ),
      ),
    )
    expect(() => read.toSQL()).toThrow(/the alias "posts_1"/)
  })

  it("keeps the alias in a CTE or a derived table that cannot see the other one", () => {
    const active = users.where(({ users: u }) => related.users.posts.exists(u))
    const { sql } = db
      .with("active", active)
      .selectFrom("active")
      .innerJoin("posts", "posts_1", ({ active: a, posts_1 }) => posts_1.userId.eq(a.id))
      .select(({ posts_1 }) => ({ id: posts_1.id }))
      .toSQL()
    expect(sql).toContain('EXISTS (SELECT 1 FROM "posts" AS "posts_1"')
    expect(sql).toContain('INNER JOIN "posts" AS "posts_1"')
  })
})

describe("a write that reads its own table", () => {
  const update = (engine: EngineName) =>
    dbFor(engine)
      .update("users")
      .set({ name: "x" })
      .where(({ users: u }) => related.users.reports.exists(u))
  const remove = (engine: EngineName) =>
    dbFor(engine)
      .deleteFrom("users")
      .where(({ users: u }) =>
        related.users.posts.exists(u, ({ posts }) => related.posts.author.notExists(posts)),
      )

  it("is refused on MySQL, at any depth", () => {
    expect(() => update("mysql").toSQL()).toThrow(UnsupportedDialectFeatureError)
    expect(() => update("mysql").toSQL()).toThrow(/the relation "reports" in an UPDATE/)
    expect(() => remove("mysql").toSQL()).toThrow(/the relation "author" in a DELETE/)
  })

  it.each(["pg", "mariadb", "sqlite", "mssql"] as const)("runs on %s", (engine) => {
    expect(update(engine).toSQL().sql).toContain("EXISTS (SELECT 1 FROM")
    expect(remove(engine).toSQL().sql).toContain("NOT EXISTS (SELECT 1 FROM")
  })
})

describe("what relations() refuses at run time", () => {
  const loose = related.users.posts as any

  it("refuses a parent that is not the columns of a table", () => {
    for (const parent of [undefined, null, "users", {}, { id: 1 }]) {
      expect(() => loose.exists(parent)).toThrow(InvalidArgumentError)
      expect(() => loose.count(parent)).toThrow(/posts\.count\(\) takes the columns of the table/)
    }
  })

  it("refuses a column a table does not have", () => {
    expect(() =>
      users.where(({ users: u }) => loose.exists(u, ({ posts }: any) => posts.titel.eq("x"))),
    ).toThrow(UnknownColumnError)
  })

  it("refuses a callback that returns no condition", () => {
    expect(() => users.where(({ users: u }) => loose.exists(u, () => undefined))).toThrow(
      /your callback returned undefined/,
    )
  })

  it("has nothing for a schema without relations", () => {
    const plain = defineSchema({ tables: { users: { id: serial().primaryKey() } } })
    expect(relations(plain)).toEqual({})
  })
})
