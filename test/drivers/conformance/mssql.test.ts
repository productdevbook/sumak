import { beforeAll, describe, it } from "vitest"

import { mssqlDialect } from "../../../src/mssql.ts"
import { driverContract } from "../../../src/testing.ts"
import { enabled, enginesOf, openEngine } from "../../integration/dockerized/engines.ts"

const DATABASE = "sumak_live_conf"
const cases = driverContract({
  dialect: mssqlDialect(),
  capabilities: {
    dialect: "mssql",
    transactions: "interactive",
    savepoints: true,
    isolation: [
      "READ UNCOMMITTED",
      "READ COMMITTED",
      "REPEATABLE READ",
      "SERIALIZABLE",
      "SNAPSHOT",
    ],
    stream: "exclusive",
    cancel: "server",
    namedStatements: false,
    settings: true,
    copy: false,
  },
  connections: 2,
  async make() {
    const { driver, close } = await openEngine("mssql", DATABASE)
    return { driver, dispose: close }
  },
})

describe.each(enginesOf("mssql"))("mssqlDriver on %s", () => {
  beforeAll(async () => {
    if (!enabled) return
    const { admin, close } = await openEngine("mssql", DATABASE)
    await admin(`ALTER DATABASE ${DATABASE} SET ALLOW_SNAPSHOT_ISOLATION ON`)
    await close()
  })
  for (const { name, run } of cases) it.skipIf(!enabled)(name, run)
})
