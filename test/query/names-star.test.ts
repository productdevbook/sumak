import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { InvalidQueryError } from "../../src/errors.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { namedDb, pgNamed } from "./names-fixture.ts"

describe("select * keeps returning keys", () => {
  it("expands to one aliased column per key when a name differs", () => {
    expect(pgNamed.selectFrom("users").selectAll().toSQL().sql).toBe(
      'SELECT "users"."id", "users"."user_name" AS "userName", "users"."created_at" AS "createdAt", "users"."org_id" AS "orgId", "users"."nick" AS "nickName" FROM "users"',
    )
  })

  it("expands users.* for one source of a join", () => {
    const q = pgNamed
      .selectFrom("users")
      .innerJoin("posts", ({ users, posts }) => posts.authorId.eq(users.id))
      .selectAll("posts")
      .toSQL()
    expect(q.sql).toBe(
      'SELECT "posts"."id", "posts"."author_id" AS "authorId", "posts"."created_at" AS "createdAt", "posts"."title" FROM "users" INNER JOIN "posts" ON ("posts"."author_id" = "users"."id")',
    )
  })

  it("expands a derived table's star inside and leaves the outer one", () => {
    const db = pgNamed
    expect(db.selectFrom(db.selectFrom("users").selectAll().as("d")).selectAll().toSQL().sql).toBe(
      'SELECT * FROM (SELECT "users"."id", "users"."user_name" AS "userName", "users"."created_at" AS "createdAt", "users"."org_id" AS "orgId", "users"."nick" AS "nickName" FROM "users") AS "d"',
    )
  })

  it("leaves * alone when no name differs", () => {
    const plain = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        casing: "snake_case",
        tables: { t: { id: serial().primaryKey(), n: integer() } },
      }),
    })
    expect(plain.selectFrom("t").selectAll().toSQL().sql).toBe('SELECT * FROM "t"')
  })

  it("does not touch the star inside count(*)", () => {
    expect(
      pgNamed
        .selectFrom("users")
        .select(({ users }) => ({ n: sql<number>`count(*)`, c: users.createdAt }))
        .toSQL().sql,
    ).toBe('SELECT count(*) AS "n", "created_at" AS "c" FROM "users"')
  })

  it("refuses an unqualified * next to a source whose columns are unknown", () => {
    const db = pgNamed
    const node = db.selectFrom("users").selectAll().build()
    const withRaw = {
      ...node,
      columns: [{ type: "star" as const }],
      joins: [
        {
          type: "join" as const,
          joinType: "INNER" as const,
          table: { type: "table_ref" as const, name: "ghosts" },
        },
      ],
    }
    expect(() => db.compile(withRaw)).toThrow(InvalidQueryError)
    expect(() => db.compile(withRaw)).toThrow(
      "select * over a source with unknown columns: list the columns",
    )
  })

  it.each(["pg", "sqlite", "mssql"] as const)("RETURNING * is aliased on %s", (dialect) => {
    const q = namedDb(dialect).insertInto("posts").values({ authorId: 1 }).returningAll().toSQL()
    expect(q.sql).toMatch(/"?\[?author_id\]?"? AS "?\[?authorId/)
  })
})
