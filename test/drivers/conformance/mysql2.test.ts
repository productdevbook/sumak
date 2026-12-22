import { describe, it } from "vitest"

import { mysqlDialect } from "../../../src/mysql.ts"
import { driverContract } from "../../../src/testing.ts"
import { enabled, enginesOf, openEngine } from "../../integration/dockerized/engines.ts"

describe.each(enginesOf("mysql", "mariadb"))("mysql2Driver on %s", (engine) => {
  const cases = driverContract({
    dialect: engine === "mariadb" ? mysqlDialect({ flavor: "mariadb" }) : mysqlDialect(),
    capabilities: {
      dialect: "mysql",
      transactions: "interactive",
      savepoints: true,
      isolation: ["READ UNCOMMITTED", "READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"],
      stream: "exclusive",
      cancel: "server",
      namedStatements: false,
      settings: true,
      copy: false,
    },
    connections: 2,
    async make() {
      const { driver, close } = await openEngine(engine, "sumak_live_conf")
      return { driver, dispose: close }
    },
  })
  for (const { name, run } of cases) it.skipIf(!enabled)(name, run)
})
