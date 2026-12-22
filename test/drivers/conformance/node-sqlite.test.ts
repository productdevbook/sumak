import { describe, it } from "vitest"

import { nodeSqliteDriver } from "../../../src/drivers/node-sqlite.ts"
import { sqliteDialect } from "../../../src/sqlite.ts"
import { driverContract } from "../../../src/testing.ts"
import { DatabaseSync } from "../../helpers/node-sqlite.ts"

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
    const db = new DatabaseSync(":memory:")
    return {
      driver: nodeSqliteDriver(db),
      async dispose() {
        db.close()
      },
    }
  },
})

describe("nodeSqliteDriver", () => {
  for (const { name, run } of cases) it(name, run)
})
