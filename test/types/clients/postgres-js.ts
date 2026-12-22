import postgres from "postgres"

import { postgresJsDriver } from "../../../src/drivers/postgres-js.ts"

postgresJsDriver(postgres())
postgresJsDriver(postgres("postgres://localhost/app", { max: 5 }), { prepare: true })
postgresJsDriver(postgres({ types: { bigint: postgres.BigInt } }))
postgresJsDriver(postgres(), {
  init: (connection) => connection`SET search_path TO app, public`,
})
