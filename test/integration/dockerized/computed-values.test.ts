import { afterAll, beforeAll, describe, it } from "vitest"

import { COMPUTED_CASES, computedTable } from "../computed-cases.ts"
import { enabled, enginesOf, openEngine } from "./engines.ts"
import type { LiveEngine } from "./engines.ts"

describe.each(enginesOf("pg", "mysql", "mariadb", "mssql"))("computed values on %s", (name) => {
  let live: LiveEngine

  beforeAll(async () => {
    if (!enabled) return
    live = await openEngine(name, "sumak_live_computed")
    for (const statement of computedTable(live.dialect.name)) await live.admin(statement)
  })
  afterAll(async () => {
    await live?.close()
  })

  it.skipIf(!enabled).each(Object.entries(COMPUTED_CASES))("%s", (_case, run) =>
    run({ dialect: live.dialect, driver: live.driver }),
  )
})
