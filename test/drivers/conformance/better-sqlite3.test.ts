import Database from "better-sqlite3"
import { describe, it } from "vitest"

import { betterSqlite3Driver } from "../../../src/drivers/better-sqlite3.ts"
import { sqliteDialect } from "../../../src/sqlite.ts"
import { driverContract } from "../../../src/testing.ts"

const cases = driverContract({
  dialect: sqliteDialect(),
  capabilities: {
    dialect: "sqlite",
    transactions: "interactive",
    savepoints: true,
    isolation: [],
    stream: "exclusive",
    cancel: "none",
    namedStatements: false,
    settings: false,
    copy: false,
  },
  async make() {
    const db = new Database(":memory:")
    return {
      driver: betterSqlite3Driver(db),
      async dispose() {
        db.close()
      },
    }
  },
})

describe("betterSqlite3Driver", () => {
  for (const { name, run } of cases) it(name, run)
})
