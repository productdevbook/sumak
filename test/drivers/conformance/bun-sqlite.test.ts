import { Database } from "bun:sqlite"
import { describe, it } from "bun:test"

import { bunSqliteDriver } from "../../../src/drivers/bun-sqlite.ts"
import { sqliteDialect } from "../../../src/sqlite.ts"
import { driverContract } from "../../../src/testing.ts"

const cases = driverContract({
  dialect: sqliteDialect(),
  capabilities: {
    dialect: "sqlite",
    transactions: "interactive",
    savepoints: true,
    isolation: [],
    stream: "interleaved",
    cancel: "none",
    namedStatements: false,
    settings: false,
    copy: false,
  },
  async make() {
    const db = new Database(":memory:")
    return {
      driver: bunSqliteDriver(db),
      async dispose() {
        db.close()
      },
    }
  },
})

describe("bunSqliteDriver", () => {
  for (const { name, run } of cases) it(name, run)
})
