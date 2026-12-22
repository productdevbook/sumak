import { beforeEach, describe, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import type { Driver } from "../../src/driver/types.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { RELATION_CASES, relationTables } from "./relation-filter-cases.ts"
import { sharedPglite } from "./shared-pglite.ts"

let driver: Driver

beforeEach(async () => {
  const pg = await sharedPglite()
  for (const statement of relationTables("pg")) await pg.exec(statement)
  driver = pgliteDriver(pg)
})

describe("relation filters on PostgreSQL", () => {
  it.each(Object.entries(RELATION_CASES))("%s", (_case, run) =>
    run({ dialect: pgDialect(), driver }),
  )
})
