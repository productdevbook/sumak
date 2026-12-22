import { afterEach, beforeEach, describe, it } from "vitest"

import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { liveSqliteDialect } from "../helpers/live-server.ts"
import { COMPUTED_CASES, computedTable } from "./computed-cases.ts"

type Handle = BetterSqlite3Database & { exec(sql: string): void; close(): void }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (path: string) => Handle

let raw: Handle

beforeEach(() => {
  raw = new Database(":memory:")
  for (const statement of computedTable("sqlite")) raw.exec(statement)
})
afterEach(() => raw.close())

describe("computed values on SQLite", () => {
  it.each(Object.entries(COMPUTED_CASES))("%s", (_case, run) =>
    run({ dialect: liveSqliteDialect(), driver: betterSqlite3Driver(raw) }),
  )
})
