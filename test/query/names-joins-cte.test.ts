import { describe, expect, it } from "vitest"

import { sql } from "../../src/query/sql.ts"
import { pgNamed } from "./names-fixture.ts"

const db = pgNamed

describe("derived tables, CTEs and values()", () => {
  it("a derived table's outputs are keys, so an outer reference is not mapped twice", () => {
    const q = db
      .selectFrom(db.selectFrom("users").select("userName", "createdAt").as("d"))
      .select("userName", "createdAt")
      .where(({ d }) => d.createdAt.isNull().not())
      .toSQL()
    expect(q.sql).toBe(
      'SELECT "userName", "createdAt" FROM (SELECT "user_name" AS "userName", "created_at" AS "createdAt" FROM "users") AS "d" WHERE (NOT ("createdAt" IS NULL))',
    )
  })

  it("a CTE's outputs are keys", () => {
    const q = db
      .with("c", db.selectFrom("users").select("userName", "createdAt"))
      .selectFrom("c")
      .select("userName")
      .where(({ c }) => c.createdAt.isNull().not())
      .toSQL()
    expect(q.sql).toBe(
      'WITH "c" AS (SELECT "user_name" AS "userName", "created_at" AS "createdAt" FROM "users") SELECT "userName" FROM "c" WHERE (NOT ("createdAt" IS NULL))',
    )
  })

  it("a CTE named like a table hides the table, so its own body reads the table", () => {
    const q = db
      .with("users", db.selectFrom("users").select("userName"))
      .selectFrom("users")
      .select("userName")
      .toSQL()
    expect(q.sql).toBe(
      'WITH "users" AS (SELECT "user_name" AS "userName" FROM "users") SELECT "userName" FROM "users"',
    )
  })

  it("a join on a derived table maps the table side only", () => {
    const q = db
      .selectFrom("users")
      .innerJoin(db.selectFrom("posts").select("authorId", "createdAt").as("p"), ({ users, p }) =>
        p.authorId.eq(users.id),
      )
      .select(({ users, p }) => ({ a: users.createdAt, b: p.createdAt }))
      .toSQL()
    expect(q.sql).toBe(
      'SELECT "users"."created_at" AS "a", "p"."createdAt" AS "b" FROM "users" INNER JOIN (SELECT "author_id" AS "authorId", "created_at" AS "createdAt" FROM "posts") AS "p" ON ("p"."authorId" = "users"."id")',
    )
  })

  it("a values() source keeps the aliases the user chose", () => {
    const rows = db.values("v", [{ orgId: 1 }])
    const q = db
      .selectFrom("users")
      .innerJoin(rows, ({ users, v }) => v.orgId.eq(users.id))
      .select(({ users, v }) => ({ a: users.orgId, b: v.orgId }))
      .toSQL()
    expect(q.sql).toContain('"v"."orgId"')
    expect(q.sql).toContain('"users"."org_id" AS "a"')
  })

  it("a column in a template is mapped with its alias", () => {
    expect(
      db
        .selectFrom("users")
        .select(({ users }) => ({ x: sql`${users.createdAt}::date` }))
        .toSQL().sql,
    ).toBe('SELECT "users"."created_at"::date AS "x" FROM "users"')
  })
})
