import type { PGlite } from "@electric-sql/pglite"
import { beforeAll } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { rangeCases } from "./range-cases.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite

beforeAll(async () => {
  pg = await sharedPglite()
})

rangeCases(() => ({ dialect: pgDialect(), driver: pgliteDriver(pg) }))
