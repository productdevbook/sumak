import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { sumak } from "../../src/sumak.ts"
import {
  IGNORES,
  RECURSIVE_CHANGES,
  RECURSIVE_INSERT,
  SOURCES,
  UPSERTS,
  play,
  tablesOf,
} from "./dml-scenarios.ts"
import { openPglite } from "./dockerized/dml-live.ts"
import type { Engine } from "./dockerized/dml-live.ts"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
) => BetterSqlite3Database & { close(): void; exec(sql: string): void }

const { t, schema, create } = tablesOf("em")
const raw = new Database(":memory:")
for (const statement of create) raw.exec(statement)
const sqlite = sumak({ dialect: sqliteDialect(), schema, driver: betterSqlite3Driver(raw) })

describe("writes on better-sqlite3 leave the table PGlite leaves", () => {
  let reference: Engine

  beforeAll(async () => {
    reference = await openPglite("em")
  }, 60_000)

  afterAll(async () => {
    raw.close()
    await reference?.close()
  })

  it.each([...SOURCES, ...UPSERTS, ...IGNORES, RECURSIVE_INSERT, ...RECURSIVE_CHANGES])(
    "$name",
    async (scenario) => {
      const want = await play(reference.db, t, scenario)
      expect(await play(sqlite, t, scenario)).toEqual(want)
    },
  )
})
