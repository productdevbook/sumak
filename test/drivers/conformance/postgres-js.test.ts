import { describe, it } from "vitest"

import { postgresJsDriver } from "../../../src/drivers/postgres-js.ts"
import { pgDialect } from "../../../src/pg.ts"
import { driverContract } from "../../../src/testing.ts"
import { enabled, enginesOf } from "../../integration/dockerized/engines.ts"
import { openPostgresJs } from "../../integration/dockerized/postgres-js-client.ts"

const cases = driverContract({
  dialect: pgDialect(),
  capabilities: {
    dialect: "pg",
    transactions: "interactive",
    savepoints: true,
    isolation: ["READ UNCOMMITTED", "READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"],
    stream: "exclusive",
    cancel: "server",
    namedStatements: false,
    settings: true,
    copy: true,
    listen: true,
  },
  connections: 2,
  async make() {
    const sql = await openPostgresJs("sumak_live_conf_postgres_js")
    return { driver: postgresJsDriver(sql), dispose: () => sql.end() }
  },
})

describe.each(enginesOf("pg"))("postgresJsDriver on %s", () => {
  for (const { name, run } of cases) it.skipIf(!enabled)(name, run)
})
