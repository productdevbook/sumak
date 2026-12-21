import { afterAll, beforeAll, describe, it } from "vitest"

import { mssqlDialect } from "../../../src/dialect/mssql.ts"
import { pgDialect } from "../../../src/dialect/pg.ts"
import { mssqlDriver } from "../../../src/drivers/mssql.ts"
import { sumak } from "../../../src/sumak.ts"
import { pgliteDriver } from "../pglite-driver.ts"
import {
  SELECT_SETUP,
  SELECT_TABLES,
  applyCases,
  distinctOnCases,
  expectSameRows,
  selectSchema,
} from "../select-emulation-cases.ts"
import { sharedPglite } from "../shared-pglite.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"

let pool: any
let mssql: any
let pg: any

const dropTables = async () => {
  for (const table of SELECT_TABLES) {
    await pool.request().query(`DROP TABLE IF EXISTS ${table}`)
  }
}

beforeAll(async () => {
  if (!enabled) return
  const module = (await import("mssql" as string)) as any
  const types = module.default ?? module
  pool = new types.ConnectionPool({
    server: "127.0.0.1",
    port: Number(env?.LIVE_MSSQL_PORT ?? 1434),
    user: "SA",
    password: "SumakTest1!",
    database: "master",
    options: { trustServerCertificate: true, encrypt: false },
  })
  await pool.connect()
  const lite = await sharedPglite()
  await dropTables()
  for (const statement of SELECT_SETUP) {
    await pool.request().query(statement)
    await lite.exec(statement)
  }
  mssql = sumak({
    dialect: mssqlDialect(),
    driver: mssqlDriver(pool, { types }),
    schema: selectSchema,
  })
  pg = sumak({ dialect: pgDialect(), driver: pgliteDriver(lite), schema: selectSchema })
}, 60_000)

afterAll(async () => {
  if (!enabled) return
  await dropTables()
  await pool.close()
})

describe.skipIf(!enabled)("lateral joins on SQL Server return the rows of PostgreSQL", () => {
  it.each(Object.entries(applyCases))("%s", async (_name, one) => {
    await expectSameRows(one, mssql, pg)
  })
})

describe.skipIf(!enabled)("DISTINCT ON on SQL Server returns the rows of PostgreSQL", () => {
  it.each(Object.entries(distinctOnCases))("%s", async (_name, one) => {
    await expectSameRows(one, mssql, pg)
  })
})
