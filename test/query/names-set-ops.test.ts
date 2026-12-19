import { describe, expect, it } from "vitest"

import { pgNamed } from "./names-fixture.ts"

const db = pgNamed

describe("UNION, INTERSECT and EXCEPT", () => {
  it("aliases both operands to keys, whichever one names the result", () => {
    const q = db
      .selectFrom("users")
      .select("nickName")
      .union(db.selectFrom("posts").select(({ posts }) => ({ nickName: posts.title })))
      .toSQL()
    expect(q.sql).toBe(
      'SELECT "nick" AS "nickName" FROM "users" UNION SELECT "title" AS "nickName" FROM "posts"',
    )
  })

  it("leaves the ORDER BY of the whole statement as an output alias", () => {
    const q = db
      .selectFrom("users")
      .select("createdAt")
      .unionAll(db.selectFrom("posts").select("createdAt"))
      .orderBy("createdAt")
      .toSQL()
    expect(q.sql).toBe(
      'SELECT "created_at" AS "createdAt" FROM "users" UNION ALL SELECT "created_at" AS "createdAt" FROM "posts" ORDER BY "createdAt" ASC',
    )
  })

  it("maps the operands of INTERSECT and EXCEPT", () => {
    const q = db
      .selectFrom("users")
      .select("orgId")
      .intersect(db.selectFrom("users").select("orgId"))
      .except(db.selectFrom("users").select("orgId"))
      .toSQL()
    expect(q.sql).toBe(
      '(SELECT "org_id" AS "orgId" FROM "users" INTERSECT SELECT "org_id" AS "orgId" FROM "users") EXCEPT SELECT "org_id" AS "orgId" FROM "users"',
    )
  })
})
