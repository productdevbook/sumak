import { describe, it } from "vitest"

import { pgliteDriver } from "../../../src/drivers/pglite.ts"
import { pgDialect } from "../../../src/pg.ts"
import { driverContract } from "../../../src/testing.ts"
import { sharedPglite } from "../../integration/shared-pglite.ts"

const cases = driverContract({
  dialect: pgDialect(),
  capabilities: {
    dialect: "pg",
    transactions: "interactive",
    savepoints: true,
    isolation: ["READ UNCOMMITTED", "READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"],
    stream: false,
    cancel: "none",
    namedStatements: false,
    settings: true,
    copy: false,
    listen: true,
  },
  async make() {
    return { driver: pgliteDriver(await sharedPglite()), dispose: async () => {} }
  },
})

describe("pgliteDriver", () => {
  for (const { name, run } of cases) it(name, run)
})
