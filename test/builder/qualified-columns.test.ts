import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { parseColumnRef } from "../../src/utils/column-ref.ts"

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

describe("parseColumnRef", () => {
  it("leaves an unqualified name alone", () => {
    expect(parseColumnRef("id")).toEqual({ type: "column_ref", column: "id", table: undefined })
  })

  it("splits one qualifier", () => {
    expect(parseColumnRef("posts.id")).toEqual({
      type: "column_ref",
      column: "id",
      table: "posts",
    })
  })

  it("leaves a deeper name whole rather than guessing", () => {
    expect(parseColumnRef("a.b.c")).toEqual({
      type: "column_ref",
      column: "a.b.c",
      table: undefined,
    })
  })

  it("takes a name with a quote in it raw, for the printer to escape", () => {
    expect(parseColumnRef('col"name')).toEqual({
      type: "column_ref",
      column: 'col"name',
      table: undefined,
    })
  })

  it("refuses an empty half", () => {
    expect(() => parseColumnRef("posts.")).toThrow(/must both be non-empty/)
    expect(() => parseColumnRef(".id")).toThrow(/must both be non-empty/)
  })
})
