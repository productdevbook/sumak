import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { InvalidQueryError } from "../../src/errors.ts"
import { integer, serial, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgNamed } from "./names-fixture.ts"

describe("a key prints the database name", () => {
  it("in the select list, WHERE, GROUP BY and ORDER BY", () => {
    const q = pgNamed
      .selectFrom("users")
      .select("userName", "createdAt")
      .where(({ users }) => users.orgId.eq(3))
      .groupBy("userName", "createdAt")
      .orderBy("createdAt")
      .toSQL()
    expect(q.sql).toBe(
      'SELECT "user_name" AS "userName", "created_at" AS "createdAt" FROM "users" WHERE ("org_id" = $1) GROUP BY "user_name", "created_at" ORDER BY "created_at" ASC',
    )
    expect(q.params).toEqual([3])
  })

  it(".name() wins over casing", () => {
    expect(pgNamed.selectFrom("users").select("nickName").toSQL().sql).toBe(
      'SELECT "nick" AS "nickName" FROM "users"',
    )
  })

  it("adds no alias when the key is the database name", () => {
    expect(pgNamed.selectFrom("users").select("id").toSQL().sql).toBe('SELECT "id" FROM "users"')
  })

  it("keeps the alias the user chose", () => {
    expect(
      pgNamed
        .selectFrom("users")
        .select(({ users }) => ({ who: users.userName }))
        .toSQL().sql,
    ).toBe('SELECT "user_name" AS "who" FROM "users"')
  })

  it("prints a schema without a mapping exactly as before", () => {
    const plain = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: { t: { createdAt: timestamp(), id: serial().primaryKey() } },
      }),
    })
    expect(plain.selectFrom("t").select("createdAt").toSQL().sql).toBe(
      'SELECT "createdAt" FROM "t"',
    )
  })

  it("maps a column of a joined table by its own table", () => {
    const q = pgNamed
      .selectFrom("users")
      .innerJoin("posts", ({ users, posts }) => posts.authorId.eq(users.id))
      .select(({ users, posts }) => ({ n: users.userName, t: posts.createdAt }))
      .toSQL()
    expect(q.sql).toBe(
      'SELECT "users"."user_name" AS "n", "posts"."created_at" AS "t" FROM "users" INNER JOIN "posts" ON ("posts"."author_id" = "users"."id")',
    )
  })

  it("resolves a correlated reference to the outer table", () => {
    const q = pgNamed
      .selectFrom("users")
      .select("id")
      .where(({ users }) =>
        users.id.in(
          pgNamed
            .selectFrom("posts")
            .select("authorId")
            .where(({ posts }) => posts.createdAt.eq(users.createdAt)),
        ),
      )
      .toSQL()
    expect(q.sql).toBe(
      'SELECT "id" FROM "users" WHERE ("id" IN (SELECT "author_id" AS "authorId" FROM "posts" WHERE ("created_at" = "users"."created_at")))',
    )
  })
})

describe("an unqualified key two joined tables print differently", () => {
  const schema = defineSchema({
    tables: {
      a: { id: serial().primaryKey(), stamp: timestamp().name("a_stamp") },
      b: { id: serial().primaryKey(), aId: integer(), stamp: timestamp().name("b_stamp") },
    },
  })
  const db = sumak({ dialect: pgDialect(), schema })

  it("throws InvalidQueryError and asks for the alias", () => {
    const build = () =>
      db
        .selectFrom("a")
        .innerJoin("b", ({ a, b }) => b.aId.eq(a.id))
        .select(({ a }) => ({ x: a.id }))
        .orderBy("stamp" as never)
        .toSQL()
    expect(build).toThrow(InvalidQueryError)
    expect(build).toThrow('"stamp" is ambiguous: qualify it with the alias')
  })

  it("maps it when both tables print the same name", () => {
    const same = defineSchema({
      casing: "snake_case",
      tables: {
        a: { id: serial().primaryKey(), madeAt: timestamp() },
        b: { id: serial().primaryKey(), aId: integer(), madeAt: timestamp() },
      },
    })
    const q = sumak({ dialect: pgDialect(), schema: same })
      .selectFrom("a")
      .innerJoin("b", ({ a, b }) => b.aId.eq(a.id))
      .select(({ a }) => ({ x: a.id }))
      .orderBy("madeAt" as never)
      .toSQL()
    expect(q.sql).toBe(
      'SELECT "a"."id" AS "x" FROM "a" INNER JOIN "b" ON ("b"."a_id" = "a"."id") ORDER BY "made_at" ASC',
    )
  })

  it("leaves an output alias that is no column of any table", () => {
    const q = db
      .selectFrom("a")
      .innerJoin("b", ({ a, b }) => b.aId.eq(a.id))
      .select(({ a }) => ({ total: a.id }))
      .orderBy("total")
      .toSQL()
    expect(q.sql).toBe(
      'SELECT "a"."id" AS "total" FROM "a" INNER JOIN "b" ON ("b"."aId" = "a"."id") ORDER BY "total" ASC',
    )
  })
})
