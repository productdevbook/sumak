import { describe, expect, expectTypeOf, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  tables: {
    users: { id: serial().primaryKey(), name: text().notNull() },
    posts: { id: serial().primaryKey(), title: text().notNull(), authorId: integer().notNull() },
  },
})

describe("innerJoinAs / leftJoinAs type the alias with the joined table", () => {
  it("innerJoinAs: the alias has the joined table's columns, the other keys keep theirs", () => {
    const q = db
      .selectFrom("users")
      .innerJoinAs("posts", "p", ({ users, p }) => {
        expectTypeOf(p).toHaveProperty("title")
        expectTypeOf(p).toHaveProperty("authorId")
        expectTypeOf(p).not.toHaveProperty("name")
        expectTypeOf(users).toHaveProperty("name")
        expectTypeOf(users).not.toHaveProperty("title")
        return users.id.eq(p.authorId)
      })
      .selectAll()
      .toSQL()
    expect(q.sql).toBe(
      'SELECT * FROM "users" INNER JOIN "posts" AS "p" ON ("users"."id" = "p"."authorId")',
    )
  })

  it("leftJoinAs: same typing", () => {
    const q = db
      .selectFrom("users")
      .leftJoinAs("posts", "p", ({ users, p }) => {
        expectTypeOf(p).toHaveProperty("title")
        expectTypeOf(p).not.toHaveProperty("name")
        return users.id.eq(p.authorId)
      })
      .selectAll()
      .toSQL()
    expect(q.sql).toBe(
      'SELECT * FROM "users" LEFT JOIN "posts" AS "p" ON ("users"."id" = "p"."authorId")',
    )
  })

  it("a column that only the left table has is rejected on the alias", () => {
    db.selectFrom("users").innerJoinAs("posts", "p", ({ p, users }) => {
      // @ts-expect-error posts has no `name` column
      void p.name
      return users.id.eq(users.id)
    })
  })
})
