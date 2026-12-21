import { describe, expect, expectTypeOf, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import {
  EmptyQueryError,
  InvalidQueryError,
  RowScopeError,
  UnknownColumnError,
} from "../../src/errors.ts"
import { jsonArrayFrom, jsonObjectFrom, multiTenant, softDelete } from "../../src/index.ts"
import { integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { dbFor, engineNames } from "./json-from-cases.ts"

const db = dbFor("pg")
const users = db.selectFrom("users").select("id")

function typeOnly(_check: () => void): void {}

describe("the SQL of .with({ relation })", () => {
  it.each(engineNames)("is that of jsonArrayFrom() on %s", (engine) => {
    const on = dbFor(engine)
    const relation = on
      .selectFrom("users")
      .select("id")
      .with({
        posts: {
          select: ["id", "title"],
          where: ({ posts }) => posts.title.like("a%"),
          orderBy: ({ posts }) => posts.id.desc(),
          limit: 5,
          with: { comments: true },
        },
      })
    const helper = on
      .selectFrom("users")
      .select("id")
      .select(({ users: u }) => ({
        posts: jsonArrayFrom(
          on
            .selectFrom("posts")
            .select("id", "title")
            .select(({ posts }) => ({
              comments: jsonArrayFrom(
                on
                  .selectFrom("comments")
                  .selectAll()
                  .where(({ comments }) => comments.postId.eq(posts.id)),
              ),
            }))
            .where(({ posts }) => posts.userId.eq(u.id))
            .where(({ posts }) => posts.title.like("a%"))
            .orderBy(({ posts }) => posts.id.desc())
            .limit(5),
        ),
      }))
    expect(relation.toSQL()).toEqual(helper.toSQL())
    const limitFirst = engine === "mariadb" || engine === "mssql"
    expect(relation.toSQL().params).toEqual(limitFirst ? [5, "a%"] : ["a%", 5])
  })

  it.each(engineNames)("is that of jsonObjectFrom() for one() on %s", (engine) => {
    const on = dbFor(engine)
    const relation = on
      .selectFrom("posts")
      .select("id")
      .with({ author: { select: ["name"], where: ({ author }) => author.name.neq("x") } })
    const helper = on
      .selectFrom("posts")
      .select("id")
      .select(({ posts }) => ({
        author: jsonObjectFrom(
          on
            .selectFrom("users", "author")
            .select("name")
            .where(({ author }) => author.id.eq(posts.userId))
            .where(({ author }) => author.name.neq("x")),
        ),
      }))
    expect(relation.toSQL()).toEqual(helper.toSQL())
  })

  it("gives a self relation an alias of its own", () => {
    expect(
      dbFor("sqlite")
        .selectFrom("users")
        .select("id")
        .with({ manager: { select: ["name"] } })
        .toSQL().sql,
    ).toBe(
      `SELECT "id", (SELECT json_object('name', "sumak_t"."name") FROM (SELECT "name" FROM "users" AS "manager" WHERE ("id" = "users"."managerId") LIMIT ?) AS "sumak_t") AS "manager" FROM "users"`,
    )
  })

  it("numbers an alias an enclosing level already has", () => {
    const { sql } = users
      .with({
        manager: {
          select: ["id"],
          with: { manager: { select: ["id"], where: ({ manager }) => manager.name.neq("x") } },
        },
      })
      .toSQL()
    expect(sql).toContain(
      'FROM "users" AS "manager_2" WHERE (("id" = "manager"."managerId") AND ("name" != $1))',
    )
    const cycle = users.with({ posts: { with: { author: { with: { posts: true } } } } }).toSQL().sql
    expect(cycle).toContain('FROM "posts" WHERE ("userId" = "users"."id")')
    expect(cycle).toContain('FROM "users" AS "author" WHERE ("id" = "posts"."userId")')
    expect(cycle).toContain('FROM "posts" AS "posts_3" WHERE ("userId" = "author"."id")')
  })

  it("refers to the parent by the alias it has in the query", () => {
    const aliased = db.selectFrom("users", "u").select("id").with({ posts: true }).toSQL().sql
    expect(aliased).toContain('WHERE ("userId" = "u"."id")')
    const clash = db.selectFrom("users", "posts").select("id").with({ posts: true }).toSQL().sql
    expect(clash).toContain('FROM "posts" AS "posts_1" WHERE ("userId" = "posts"."id")')
  })

  it("matches every column of a composite key, and reads a table of a namespace", () => {
    const on = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        schemas: ["shop"],
        tables: {
          orders: { id: serial().primaryKey(), region: text(), no: integer() },
          "shop.lines": { id: serial().primaryKey(), region: text(), orderNo: integer() },
        },
        relations: ({ many }) => ({
          orders: {
            lines: many("shop.lines", { from: ["region", "no"], to: ["region", "orderNo"] }),
          },
        }),
      }),
    })
    const { sql } = on
      .selectFrom("orders")
      .select("id")
      .with({ lines: { select: ["id"] } })
      .toSQL()
    expect(sql).toContain(
      'FROM "shop"."lines" WHERE (("region" = "orders"."region") AND ("orderNo" = "orders"."no"))',
    )
  })

  it("still adds a CTE when the first argument is a name", () => {
    const { sql } = db
      .selectFrom("users")
      .with("authors", db.selectFrom("posts").select("userId"))
      .innerJoin("authors", ({ users: u, authors }) => authors.userId.eq(u.id))
      .select("name")
      .with({ manager: { select: ["name"] } })
      .toSQL()
    expect(sql).toContain('WITH "authors" AS (SELECT "userId" FROM "posts") SELECT "name", (SELECT')
  })
})

describe("the types of .with({ relation })", () => {
  it("adds an array for many() and a nullable object for one()", () => {
    const query = users.with({
      posts: {
        select: ["id", "title"],
        with: { author: { select: ["name"] }, comments: true },
      },
      manager: true,
    })
    expectTypeOf(query.many).returns.resolves.toEqualTypeOf<
      {
        id: number
        posts: {
          id: number
          title: string
          author: { name: string } | null
          comments: { id: number; postId: number; body: string | null }[]
        }[]
        manager: { id: number; name: string; email: string; managerId: number | null } | null
      }[]
    >()
    const plain = users.with({ posts: { select: ["id", "title"] } })
    expectTypeOf(plain.many).returns.resolves.toEqualTypeOf<
      { id: number; posts: { id: number; title: string }[] }[]
    >()
  })

  it("refuses what the schema does not relate", () => {
    typeOnly(() => {
      // @ts-expect-error not a relation of users
      users.with({ nope: true })
      // @ts-expect-error one of the two is not a relation of users
      users.with({ posts: true, nope: true })
      // @ts-expect-error not a relation of posts
      users.with({ posts: { with: { manager: true } } })
      // @ts-expect-error not a column of posts
      users.with({ posts: { select: ["name"] } })
      // @ts-expect-error one() has no limit
      users.with({ manager: { limit: 1 } })
      // @ts-expect-error one() has no order
      users.with({ manager: { orderBy: () => db.selectFrom("users") as any } })
      // @ts-expect-error not an option
      users.with({ posts: { were: 1 } })
      const named = db.selectFrom("users").select(({ users: u }) => ({ posts: u.id }))
      // @ts-expect-error posts is already selected
      named.with({ posts: true })
      const derived = db.selectFrom(users.as("d")).select("id")
      // @ts-expect-error the source is not a table of the schema
      derived.with({ posts: true })
      const cte = db.with("c", users).selectFrom("c").select("id")
      // @ts-expect-error a CTE has no relations
      cte.with({ posts: true })
    })
  })
})

describe("what .with({ relation }) refuses at run time", () => {
  const loose = users as any
  const refused = (run: () => unknown, message: RegExp) => {
    expect(run).toThrow(InvalidQueryError)
    expect(run).toThrow(message)
  }

  it("refuses an unknown relation, option and value", () => {
    refused(() => loose.with({ nope: true }), /"nope" is not a relation of "users"; it has posts/)
    refused(() => loose.with({ posts: { were: 1 } }), /"were" is not an option/)
    refused(() => loose.with({ posts: false }), /takes true or an object/)
    refused(() => loose.with(null), /takes a name and a query, or an object/)
    expect(() => loose.with({})).toThrow(EmptyQueryError)
  })

  it("refuses a column the related table does not have", () => {
    for (const options of [
      { select: ["titel"] },
      { where: ({ posts }: any) => posts.titel.eq("x") },
      { orderBy: ({ posts }: any) => posts.titel.asc() },
    ]) {
      expect(() => loose.with({ posts: options })).toThrow(UnknownColumnError)
      expect(() => loose.with({ posts: options })).toThrow(/"titel" is not a column of "posts"/)
    }
  })

  it("refuses an order and a limit on one()", () => {
    refused(() => loose.with({ manager: { limit: 1 } }), /has no orderBy and no limit/)
    refused(() => loose.with({ manager: { orderBy: () => [] } }), /has no orderBy and no limit/)
  })

  it("refuses a name that is already selected", () => {
    refused(() => loose.with({ posts: true }).with({ posts: true }), /"posts" is already selected/)
  })

  it("refuses a source that is not a table of the schema", () => {
    const message = /reads relations of a schema table/
    refused(() => (db.selectFrom(users.as("d")) as any).with({ posts: true }), message)
    refused(
      () => (db.with("users", users).selectFrom("users") as any).with({ posts: true }),
      message,
    )
  })
})

describe("row scoping of related tables", () => {
  const schema = defineSchema({
    tables: {
      users: { id: serial().primaryKey(), tenant_id: integer(), deleted_at: timestamp() },
      posts: {
        id: serial().primaryKey(),
        userId: integer().notNull(),
        tenant_id: integer(),
        deleted_at: timestamp(),
      },
    },
    relations: ({ one, many }) => ({
      users: { posts: many("posts", { from: "id", to: "userId" }) },
      posts: { author: one("users", { from: "userId", to: "id" }) },
    }),
  })

  it("multiTenant filters every level, or refuses the statement", () => {
    const scoped = (tenantId: () => unknown) =>
      sumak({
        dialect: pgDialect(),
        schema,
        plugins: [multiTenant({ tables: ["users", "posts"], tenantId })],
      })
        .selectFrom("users")
        .select("id")
        .with({ posts: { select: ["id"], with: { author: { select: ["id"] } } } })
    const { sql, params } = scoped(() => 7).toSQL()
    expect(params).toEqual([7, 1, 7, 7])
    expect(sql.match(/"tenant_id" = \$\d/g)).toHaveLength(3)
    expect(() => scoped(() => undefined).toSQL()).toThrow(RowScopeError)
  })

  it("softDelete hides the deleted rows of a related table", () => {
    const { sql } = sumak({
      dialect: pgDialect(),
      schema,
      plugins: [softDelete({ tables: ["users", "posts"] })],
    })
      .selectFrom("posts")
      .select("id")
      .with({ author: { select: ["id"] } })
      .toSQL()
    expect(sql).toMatch(/FROM "users" AS "author" WHERE .*"deleted_at" IS NULL/)
  })
})

describe("a CTE with the name of a related table", () => {
  const cte = db.selectFrom("comments").select("id")

  it("is refused before and after .with({ relation })", () => {
    expect(() => db.with("posts", cte).selectFrom("users").with({ posts: true })).toThrow(
      InvalidQueryError,
    )
    expect(() => db.selectFrom("users").with({ posts: true }).with("posts", cte)).toThrow(
      InvalidQueryError,
    )
    expect(() =>
      db
        .with("comments", cte)
        .selectFrom("users")
        .with({ posts: { with: { comments: true } } }),
    ).toThrow(InvalidQueryError)
  })

  it("is allowed under another name", () => {
    const { sql } = db.with("recent", cte).selectFrom("users").with({ posts: true }).toSQL()
    expect(sql).toMatch(/^WITH "recent" AS/)
  })
})
