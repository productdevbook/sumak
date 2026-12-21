import { afterAll, beforeAll, describe, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import {
  SELECT_SETUP,
  distinctOnCases,
  expectSameRows,
  selectSchema,
} from "./select-emulation-cases.ts"
import { sharedPglite } from "./shared-pglite.ts"

const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
) => BetterSqlite3Database & { close(): void }

let raw: BetterSqlite3Database & { close(): void }
let sqlite: any
let pg: any

beforeAll(async () => {
  raw = new Database(":memory:")
  const lite = await sharedPglite()
  for (const statement of SELECT_SETUP) {
    raw.exec(statement)
    await lite.exec(statement)
  }
  sqlite = sumak({
    dialect: sqliteDialect(),
    driver: betterSqlite3Driver(raw),
    schema: selectSchema,
  })
  pg = sumak({ dialect: pgDialect(), driver: pgliteDriver(lite), schema: selectSchema })
}, 60_000)

afterAll(() => {
  raw.close()
})

describe("DISTINCT ON on SQLite returns the rows of PostgreSQL", () => {
  it.each(Object.entries(distinctOnCases))("%s", async (_name, one) => {
    await expectSameRows(one, sqlite, pg)
  })
})
