import { afterAll, beforeEach, describe } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { jsonRelationCases } from "../helpers/json-relations.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

type Raw = BetterSqlite3Database & { close(): void }
const Database = (await import("better-sqlite3" as any)).default as new (path: string) => Raw

let sqlite: Raw | undefined

beforeEach(() => {
  sqlite?.close()
  sqlite = new Database(":memory:")
})

afterAll(() => sqlite?.close())

describe("nested rows on PGlite", () => {
  jsonRelationCases("pg", async () => ({
    dialect: pgDialect(),
    driver: pgliteDriver(await sharedPglite()),
  }))
})

describe("nested rows on better-sqlite3", () => {
  jsonRelationCases("sqlite", async () => ({
    dialect: sqliteDialect(),
    driver: betterSqlite3Driver(sqlite!),
  }))
})
