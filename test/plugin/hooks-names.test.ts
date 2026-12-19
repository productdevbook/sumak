import { describe, expect, it } from "vitest"

import { pgNamed } from "../query/names-fixture.ts"

describe("hooks and the names pass", () => {
  it("a before-hook sees keys", () => {
    const seen: string[] = []
    const db = pgNamed
    db.hook("select:before", ({ node }) => {
      seen.push(JSON.stringify(node.columns))
    })
    db.selectFrom("users").select("createdAt").toSQL()
    expect(seen[0]).toContain('"column":"createdAt"')
    expect(seen[0]).not.toContain("created_at")
  })

  it("query:after sees the mapped node, the one that printed", () => {
    const db = pgNamed.use()
    const nodes: string[] = []
    const sqls: string[] = []
    db.hook("query:after", ({ node, query }) => {
      nodes.push(JSON.stringify(node))
      sqls.push(query.sql)
    })
    db.selectFrom("users").select("createdAt").toSQL()
    expect(nodes[0]).toContain('"column":"created_at"')
    expect(sqls[0]).toBe('SELECT "created_at" AS "createdAt" FROM "users"')
  })
})
