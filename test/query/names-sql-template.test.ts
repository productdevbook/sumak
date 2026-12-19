import { describe, expect, it } from "vitest"

import { sql } from "../../src/query/sql.ts"
import { pgNamed } from "./names-fixture.ts"

const db = pgNamed

describe("sql templates", () => {
  it("map a column Expression and leave the text alone", () => {
    const q = db
      .selectFrom("users")
      .select(({ users }) => ({ x: sql`lower(${users.userName}) || 'created_at'` }))
      .toSQL()
    expect(q.sql).toBe('SELECT lower("users"."user_name") || \'created_at\' AS "x" FROM "users"')
  })

  it("map a bare key inside the template through the only table", () => {
    const q = db
      .selectFrom("users")
      .select(({ users }) => ({ x: sql`${sql.ref("createdAt")}` }))
      .where(({ users }) => users.id.eq(1))
      .toSQL()
    expect(q.sql).toBe('SELECT "created_at" AS "x" FROM "users" WHERE ("id" = $1)')
  })

  it("never map sql.unsafe text", () => {
    const q = db
      .selectFrom("users")
      .select(() => ({ x: sql.unsafe<string>("created_at") }))
      .toSQL()
    expect(q.sql).toBe('SELECT created_at AS "x" FROM "users"')
  })

  it("map the column of a template used as a condition", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => sql<boolean>`${users.orgId} > 3`)
      .toSQL()
    expect(q.sql).toBe('SELECT "id" FROM "users" WHERE "users"."org_id" > 3')
  })

  it("leave a table name from sql.table alone", () => {
    const q = db
      .selectFrom("users")
      .select(() => ({ x: sql`${sql.table("users")}` }))
      .toSQL()
    expect(q.sql).toBe('SELECT "users" AS "x" FROM "users"')
  })
})
