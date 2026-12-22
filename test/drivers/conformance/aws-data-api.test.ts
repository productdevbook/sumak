import { describe, it } from "vitest"

import { pgDialect } from "../../../src/pg.ts"
import { driverContract } from "../../../src/testing.ts"
import { openDataApi } from "../../integration/dockerized/aws-data-api-client.ts"
import { enabled, enginesOf } from "../../integration/dockerized/engines.ts"

// The driver is src/drivers/aws-data-api.ts, in front of a stand-in of the service.
const cases = driverContract({
  dialect: pgDialect(),
  capabilities: {
    dialect: "pg",
    transactions: "interactive",
    savepoints: false,
    isolation: ["READ UNCOMMITTED", "READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"],
    stream: false,
    cancel: "local",
    namedStatements: false,
    settings: true,
    copy: false,
    castParams: true,
  },
  async make() {
    const { driver, close } = await openDataApi("sumak_live_conf_data_api")
    return { driver, dispose: close }
  },
})

describe.each(enginesOf("pg"))("dataApiDriver in front of %s", () => {
  for (const { name, run } of cases) it.skipIf(!enabled)(name, run)
})
