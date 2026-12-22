import { describe, it } from "vitest"

import { pgDialect } from "../../../src/pg.ts"
import { driverContract } from "../../../src/testing.ts"
import { enabled, enginesOf } from "../../integration/dockerized/engines.ts"
import { openNeonHttp } from "../../integration/dockerized/neon-http-client.ts"

// The driver is src/drivers/neon-http.ts, in front of a stand-in of Neon's endpoint.
const cases = driverContract({
  dialect: pgDialect(),
  capabilities: {
    dialect: "pg",
    transactions: "batch",
    savepoints: false,
    isolation: ["READ UNCOMMITTED", "READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"],
    stream: false,
    cancel: "local",
    namedStatements: false,
    settings: false,
    copy: false,
  },
  async make() {
    const { driver, close } = await openNeonHttp("sumak_live_conf_neon")
    return { driver, dispose: close }
  },
})

describe.each(enginesOf("pg"))("neonHttpDriver in front of %s", () => {
  for (const { name, run } of cases) it.skipIf(!enabled)(name, run)
})
