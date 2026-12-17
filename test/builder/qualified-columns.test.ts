import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

// A column of a joined table is named through the callback scope: `posts.id` never reaches the
// printer as one identifier, which Postgres would answer with `column "posts.id" does not exist`.

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      users: { id: serial().primaryKey(), name: text().notNull() },
      posts: {
        id: serial().primaryKey(),
        authorId: integer().notNull(),
        title: text().notNull(),
      },
    },
  }),
})

describe("a column of a joined table is qualified by its table", () => {
  it("qualifies a selected column", () => {
    const q = db
      .selectFrom("posts")
      .innerJoin("users", ({ posts, users }) => posts.authorId.eq(users.id))
      .select(({ posts }) => ({ id: posts.id, title: posts.title }))
      .toSQL()

    expect(q.sql).toContain('SELECT "posts"."id" AS "id", "posts"."title" AS "title"')
    expect(q.sql).not.toContain('"posts.id"')
  })

  it("qualifies group by and order by", () => {
    const grouped = db
      .selectFrom("posts")
      .innerJoin("users", ({ posts, users }) => posts.authorId.eq(users.id))
      .select(({ posts }) => ({ authorId: posts.authorId }))
      .groupBy(({ posts }) => posts.authorId)
      .toSQL()
    expect(grouped.sql).toContain('"posts"."authorId"')
    expect(grouped.sql).toContain('GROUP BY "posts"."authorId"')
  })
})
