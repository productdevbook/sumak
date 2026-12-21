import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "../integration/pglite-driver.ts"
import { sharedPglite } from "../integration/shared-pglite.ts"

// `.with()` used to return the same builder type it was called on, so the CTE
// name was not a table anyone could join. `bench/src/scenarios.ts` reached for
// `"recent_posts" as never` and an `any` callback to measure the shape at all,
// which is a footgun standing where a type should be.

let pg: PGlite
let db: ReturnType<typeof make>

function make(engine: PGlite) {
  return sumak({
    dialect: pgDialect(),
    driver: pgliteDriver(engine),
    schema: defineSchema({
      tables: {
        users: { id: serial().primaryKey(), name: text().notNull() },
        posts: {
          id: serial().primaryKey(),
          authorId: integer().notNull(),
          published: integer().notNull(),
        },
      },
    }),
  })
}

beforeEach(async () => {
  pg = await sharedPglite()
  await pg.exec(`
    CREATE TABLE users (id integer primary key, name text not null);
    CREATE TABLE posts (id integer primary key, "authorId" integer not null, published integer not null);
    INSERT INTO users VALUES (1, 'ada'), (2, 'grace');
    INSERT INTO posts VALUES (1, 1, 1), (2, 1, 0), (3, 2, 1);
  `)
  db = make(pg)
}, 60_000)

describe("a CTE is a table you can join", () => {
  it("carries the CTE's columns into the join, with their types", async () => {
    const recent = db
      .selectFrom("posts")
      .select("id", "authorId")
      .where(({ posts }) => posts.published.gt(0))

    const rows = await db
      .with("recent_posts", recent)
      .selectFrom("users")
      .innerJoin("recent_posts", ({ users, recent_posts }) => users.id.eq(recent_posts.authorId))
      .select(({ users }) => ({ id: users.id, name: users.name }))
      .many()

    expect(rows.map((r) => r.name).sort()).toEqual(["ada", "grace"])
  })

  it("names an unknown CTE column as an error", () => {
    const recent = db.selectFrom("posts").select("id", "authorId")

    expect(() =>
      db
        .with("recent_posts", recent)
        .selectFrom("users")
        .innerJoin("recent_posts", ({ users, recent_posts }) =>
          // @ts-expect-error published is not in the CTE's projection
          users.id.eq(recent_posts.published),
        ),
    ).toThrow('"published" is not a column of "recent_posts"')
  })

  it("emits the CTE ahead of the query", async () => {
    const recent = db
      .selectFrom("posts")
      .select("id", "authorId")
      .where(({ posts }) => posts.published.gt(0))

    const { sql } = db
      .with("recent_posts", recent)
      .selectFrom("users")
      .innerJoin("recent_posts", ({ users, recent_posts }) => users.id.eq(recent_posts.authorId))
      .select(({ users }) => ({ name: users.name }))
      .toSQL()

    expect(sql.startsWith('WITH "recent_posts" AS')).toBe(true)
    expect(sql).toContain('INNER JOIN "recent_posts"')
  })
})
