import { beforeEach, describe, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import type { Driver } from "../../src/driver/types.ts"
import { COMPUTED_CASES, computedTable } from "./computed-cases.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let driver: Driver

beforeEach(async () => {
  const pg = await sharedPglite()
  for (const statement of computedTable("pg")) await pg.exec(statement)
  driver = pgliteDriver(pg)
})

describe("computed values on PostgreSQL", () => {
  it.each(Object.entries(COMPUTED_CASES))("%s", (_case, run) =>
    run({ dialect: pgDialect(), driver }),
  )
})
