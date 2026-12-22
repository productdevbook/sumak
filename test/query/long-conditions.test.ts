import { describe, expect, it } from "vitest"

import { multiTenant } from "../../src/plugin/factories.ts"
import { dialects, makeDb } from "./fixture.ts"

const LENGTH = 5000

describe.each(["pg", "mysql", "sqlite"] as const)("thousands of conditions on %s", (name) => {
  const db = makeDb(dialects[name], [
    multiTenant({ tables: ["users"], column: "tenantId", tenantId: () => -1 }),
  ])
  const bound = [...Array.from({ length: LENGTH }, (_, i) => i), -1]

  it("compile in the order they were added, with the plugin's condition last", () => {
    let query = db.selectFrom("users").select("id")
    for (let i = 0; i < LENGTH; i++) query = query.where(({ users }) => users.age.gt(i))
    const { sql, params } = query.toSQL()
    expect(params).toEqual(bound)
    expect(sql.match(/ AND /g)).toHaveLength(LENGTH)
  })

  it("compile in an UPDATE and a DELETE", () => {
    let update = db.update("users").set({ name: "a" })
    let remove = db.deleteFrom("users")
    for (let i = 0; i < LENGTH; i++) {
      update = update.where(({ users }) => users.age.gt(i))
      remove = remove.where(({ users }) => users.age.gt(i))
    }
    expect(update.toSQL().params).toEqual(["a", ...bound])
    expect(remove.toSQL().params).toEqual(bound)
  })
})
