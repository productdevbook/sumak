import { afterEach, beforeEach, describe, it } from "vitest"

import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { liveSqliteDialect } from "../helpers/live-server.ts"
import { RELATION_CASES, relationTables } from "./relation-filter-cases.ts"

type Handle = BetterSqlite3Database & { exec(sql: string): void; close(): void }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (path: string) => Handle

let raw: Handle

beforeEach(() => {
  raw = new Database(":memory:")
  for (const statement of relationTables("sqlite")) raw.exec(statement)
})
afterEach(() => raw.close())

describe("relation filters on SQLite", () => {
  it.each(Object.entries(RELATION_CASES))("%s", (_case, run) =>
    run({ dialect: liveSqliteDialect(), driver: betterSqlite3Driver(raw) }),
  )
})
