import { afterAll, beforeAll, describe, it } from "vitest"

import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import { pgDialect } from "../../../src/dialect/pg.ts"
import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { sumak } from "../../../src/sumak.ts"
import { pgliteDriver } from "../pglite-driver.ts"
import {
  SELECT_SETUP,
  SELECT_TABLES,
  distinctOnCases,
  expectSameRows,
  selectSchema,
} from "../select-emulation-cases.ts"
import { sharedPglite } from "../shared-pglite.ts"

// Runs against MySQL, or MariaDB when LIVE_MYSQL_PORT points at one.
const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"

let pool: any
let mysql: any
let pg: any

const dropTables = async () => {
  for (const table of SELECT_TABLES) await pool.query(`DROP TABLE IF EXISTS ${table}`)
}

beforeAll(async () => {
  if (!enabled) return
  const { createPool } = (await import("mysql2/promise" as string)) as {
    createPool: (cfg: unknown) => any
  }
  pool = createPool({
    host: "127.0.0.1",
    port: Number(env?.LIVE_MYSQL_PORT ?? 3307),
    user: "root",
    password: "sumak",
    database: "sumak_test",
    allowPublicKeyRetrieval: true,
  })
  const [info] = await pool.query("SELECT VERSION() AS v")
  const version = /^(\d+\.\d+)/.exec(info[0].v)![1]!
  const dialect = mysqlDialect(
    /mariadb/i.test(info[0].v) ? { flavor: "mariadb", version } : { version },
  )
  const lite = await sharedPglite()
  await dropTables()
  for (const statement of SELECT_SETUP) {
    await pool.query(statement)
    await lite.exec(statement)
  }
  mysql = sumak({ dialect, driver: mysql2Driver(pool), schema: selectSchema })
  pg = sumak({ dialect: pgDialect(), driver: pgliteDriver(lite), schema: selectSchema })
}, 60_000)

afterAll(async () => {
  if (!enabled) return
  await dropTables()
  await pool.end()
})

describe.skipIf(!enabled)("DISTINCT ON on MySQL and MariaDB returns the rows of PostgreSQL", () => {
  it.each(Object.entries(distinctOnCases))("%s", async (_name, one) => {
    await expectSameRows(one, mysql, pg)
  })
})
