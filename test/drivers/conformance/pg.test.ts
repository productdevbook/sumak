import { describe, it } from "vitest"

import { pgDialect } from "../../../src/pg.ts"
import { driverContract } from "../../../src/testing.ts"
import { enabled, enginesOf, openEngine } from "../../integration/dockerized/engines.ts"

const cases = driverContract({
  dialect: pgDialect(),
  capabilities: {
    dialect: "pg",
    transactions: "interactive",
    savepoints: true,
    isolation: ["READ UNCOMMITTED", "READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"],
    stream: "exclusive",
    cancel: "server",
    namedStatements: true,
    settings: true,
    copy: true,
    listen: true,
  },
  connections: 2,
  async make() {
    const { driver, close } = await openEngine("pg", "sumak_live_conf")
    return { driver, dispose: close }
  },
})

describe.each(enginesOf("pg"))("pgDriver on %s", () => {
  for (const { name, run } of cases) it.skipIf(!enabled)(name, run)
})
