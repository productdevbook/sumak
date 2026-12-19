import { describe, expect, it } from "vitest"

import { placeholder } from "../../src/builder/compiled.ts"
import { multiTenant } from "../../src/plugin/factories.ts"
import { namedDb } from "../query/names-fixture.ts"

describe("a compiled query with a late tenant id and a mapped column", () => {
  it("binds the id at every call and prints the database name", () => {
    let current = 1
    const db = namedDb("pg", [
      multiTenant({ tables: ["users"], tenantId: () => current, column: "orgId" }),
    ])
    const q = db
      .selectFrom("users")
      .select("userName")
      .where(({ users }) => users.createdAt.gt(placeholder("since")))
      .toCompiled<{ since: Date }>()
    expect(q.sql).toBe(
      'SELECT "user_name" AS "userName" FROM "users" WHERE (("created_at" > $1) AND ("org_id" = $2))',
    )
    expect(q({ since: new Date(0) }).params).toEqual(["1970-01-01T00:00:00.000Z", 1])
    current = 2
    expect(q({ since: new Date(0) }).params).toEqual(["1970-01-01T00:00:00.000Z", 2])
  })
})
