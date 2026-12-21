import { describe, expect, expectTypeOf, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      users: { id: serial().primaryKey(), name: text().notNull() },
      posts: { id: serial().primaryKey(), title: text().notNull(), authorId: integer().notNull() },
    },
  }),
})

describe("innerJoin / leftJoin with an alias type the alias with the joined table", () => {
  it("innerJoin: the alias has the joined table's columns, the other keys keep theirs", () => {
    const q = db
      .selectFrom("users")
      .innerJoin("posts", "p", ({ users, p }) => {
        expectTypeOf(p).toHaveProperty("title")
        expectTypeOf(p).toHaveProperty("authorId")
        expectTypeOf(p).not.toHaveProperty("name")
        expectTypeOf(users).toHaveProperty("name")
        expectTypeOf(users).not.toHaveProperty("title")
        return users.id.eq(p.authorId)
      })
      .selectAll("users")
      .toSQL()
    expect(q.sql).toBe(
      'SELECT "users".* FROM "users" INNER JOIN "posts" AS "p" ON ("users"."id" = "p"."authorId")',
    )
  })

  it("leftJoin: same typing", () => {
    const q = db
      .selectFrom("users")
      .leftJoin("posts", "p", ({ users, p }) => {
        expectTypeOf(p).toHaveProperty("title")
        expectTypeOf(p).not.toHaveProperty("name")
        return users.id.eq(p.authorId)
      })
      .selectAll("users")
      .toSQL()
    expect(q.sql).toBe(
      'SELECT "users".* FROM "users" LEFT JOIN "posts" AS "p" ON ("users"."id" = "p"."authorId")',
    )
  })

  it("a column that only the left table has is rejected on the alias", () => {
    expect(() =>
      db.selectFrom("users").innerJoin("posts", "p", ({ p, users }) => {
        // @ts-expect-error posts has no `name` column
        void p.name
        return users.id.eq(users.id)
      }),
    ).toThrow('"name" is not a column of "p"')
  })
})
