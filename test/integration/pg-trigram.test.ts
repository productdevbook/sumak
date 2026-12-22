import { PGlite } from "@electric-sql/pglite"
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm"
import { afterAll, beforeAll } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { trigramCases } from "./trigram-cases.ts"

let pg: PGlite

beforeAll(async () => {
  pg = new PGlite({ extensions: { pg_trgm } })
  await pg.exec("CREATE EXTENSION pg_trgm")
})

afterAll(async () => {
  await pg?.close()
})

trigramCases(() => ({ dialect: pgDialect(), driver: pgliteDriver(pg) }))
