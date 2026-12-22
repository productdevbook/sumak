import { afterAll, beforeAll, beforeEach, describe, it } from "vitest"

import { RELATION_CASES, relationTables } from "../relation-filter-cases.ts"
import { enabled, enginesOf, openEngine } from "./engines.ts"
import type { LiveEngine } from "./engines.ts"

describe.each(enginesOf("pg", "mysql", "mariadb", "mssql"))("relation filters on %s", (name) => {
  let live: LiveEngine

  beforeAll(async () => {
    if (enabled) live = await openEngine(name, "sumak_live_relation_filters")
  })
  beforeEach(async () => {
    if (!enabled) return
    for (const statement of relationTables(live.dialect.name)) await live.admin(statement)
  })
  afterAll(async () => {
    await live?.close()
  })

  it.skipIf(!enabled).each(Object.entries(RELATION_CASES))("%s", (_case, run) =>
    run({ dialect: live.dialect, driver: live.driver }),
  )
})
