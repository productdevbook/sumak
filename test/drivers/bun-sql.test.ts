import { describe, expect, it } from "bun:test"

import { SQL } from "bun"

import type { BunSqlDriverOptions } from "../../src/drivers/bun-sql.ts"
import { bunSqlDriver } from "../../src/drivers/bun-sql.ts"
import { livePorts } from "../helpers/live-server.ts"
import { bunSqlRuns, openBunSql } from "../integration/dockerized/bun-sql-client.ts"
import type { BunSqlEngine } from "../integration/dockerized/bun-sql-client.ts"
import { enabled, enginesOf } from "../integration/dockerized/engines.ts"
import { mysqlClientChecks } from "./mysql-client-checks.ts"
import { pgClientChecks } from "./pg-client-checks.ts"

const live = it.skipIf(!enabled || !bunSqlRuns)

for (const engine of enginesOf("pg", "mysql", "mariadb") as BunSqlEngine[]) {
  const checksOf = engine === "pg" ? pgClientChecks : mysqlClientChecks
  const checks = checksOf(async (options) => {
    const sql = await openBunSql(engine, "sumak_live_bun_sql")
    return { driver: bunSqlDriver(sql, options), close: () => sql.close() }
  })
  describe(`bunSqlDriver on ${engine}`, () => {
    for (const { name, run } of checks) live(name, run)
  })
}

describe("bunSqlDriver", () => {
  live.skipIf(!enginesOf("pg").length)(
    "takes the SQL of bun, and init its connection",
    async () => {
      const sql = new SQL(`postgres://postgres:sumak@127.0.0.1:${livePorts.pg}/postgres`)
      const options: BunSqlDriverOptions<SQL> = {
        init: async (connection) => {
          await connection`SET application_name = 'typed'`
        },
      }
      const driver = bunSqlDriver(sql, options)
      expect(await driver.query("SELECT current_setting('application_name') AS v", [])).toEqual([
        { v: "typed" },
      ])
      await driver.close!()
      await expect(driver.query("SELECT 1", [])).rejects.toThrow()
    },
  )
})
