import { describe, it } from "vitest"

import { postgresJsDriver } from "../../../src/drivers/postgres-js.ts"
import { pgClientChecks } from "../../drivers/pg-client-checks.ts"
import { enabled, enginesOf } from "./engines.ts"
import { openPostgresJs } from "./postgres-js-client.ts"

describe.each(enginesOf("pg"))("postgresJsDriver on %s", () => {
  for (const prepare of [false, true]) {
    describe(`with prepare: ${prepare}`, () => {
      const checks = pgClientChecks(async (options) => {
        const sql = await openPostgresJs("sumak_live_postgres_js")
        return { driver: postgresJsDriver(sql, { prepare, ...options }), close: () => sql.end() }
      })
      for (const { name, run } of checks) it.skipIf(!enabled)(name, run)
    })
  }
})
