import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { mssqlDialect } from "../../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import type { Driver } from "../../../src/driver/types.ts"
import { mssqlDriver } from "../../../src/drivers/mssql.ts"
import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { UnsupportedDialectFeatureError } from "../../../src/errors.ts"
import { applyMigration, planMigration } from "../../../src/migrate/runner.ts"
import { interval, text } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"
import { expectedRow, runAllTypes } from "./all-types.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"
const DATABASE = "sumak_live_types"
const TABLES = ["st_serial", "st_bigserial", "st_types", "st_keyed"]

let mysqlPool: any
let mysqlDriverInstance: Driver
let mssqlPool: any
let mssqlDriverInstance: Driver

beforeAll(async () => {
  if (!enabled) return
  const mysql2 = (await import("mysql2/promise" as string)) as { createPool: (cfg: unknown) => any }
  const config = {
    host: "127.0.0.1",
    port: Number(env?.LIVE_MYSQL_PORT ?? 3307),
    user: "root",
    password: "sumak",
    allowPublicKeyRetrieval: true,
    connectionLimit: 1,
  }
  const admin = mysql2.createPool(config)
  await admin.query(`CREATE DATABASE IF NOT EXISTS ${DATABASE}`)
  await admin.end()
  mysqlPool = mysql2.createPool({ ...config, database: DATABASE })
  mysqlDriverInstance = mysql2Driver(mysqlPool)

  const mssql = (await import("mssql" as string)) as {
    ConnectionPool: new (cfg: unknown) => any
  }
  const mssqlConfig = {
    server: "127.0.0.1",
    port: Number(env?.LIVE_MSSQL_PORT ?? 1434),
    user: "SA",
    password: "SumakTest1!",
    options: { trustServerCertificate: true, encrypt: false },
  }
  const master = new mssql.ConnectionPool({ ...mssqlConfig, database: "master" })
  await master.connect()
  await master.request().query(`IF DB_ID('${DATABASE}') IS NULL CREATE DATABASE ${DATABASE}`)
  await master.close()
  mssqlPool = new mssql.ConnectionPool({ ...mssqlConfig, database: DATABASE, pool: { max: 1 } })
  await mssqlPool.connect()
  mssqlDriverInstance = mssqlDriver(mssqlPool)
})

afterAll(async () => {
  if (!enabled) return
  await mysqlPool?.end()
  await mssqlPool?.close()
})

describe.skipIf(!enabled)("every column factory on a real server", () => {
  it("mysql: creates, inserts, reads back and plans no changes", async () => {
    const out = await runAllTypes(mysqlDialect(), mysqlDriverInstance, async () => {
      await mysqlPool.query("SET FOREIGN_KEY_CHECKS = 0")
      await mysqlPool.query(`DROP TABLE IF EXISTS ${TABLES.join(", ")}`)
      await mysqlPool.query("SET FOREIGN_KEY_CHECKS = 1")
    })
    expect(out.serials).toEqual([1, 2])
    expect(out.bigserials).toEqual([1, 2])
    expect(out.row).toEqual(expectedRow)
    expect(out.plan).toEqual([])
    expect(out.warnings).toEqual([])
    expect(out.removals).toEqual([])
  })

  it("mssql: creates, inserts, reads back and plans no changes", async () => {
    const out = await runAllTypes(mssqlDialect(), mssqlDriverInstance, async () => {
      for (const table of TABLES) {
        await mssqlPool
          .request()
          .query(`IF OBJECT_ID('${table}', 'U') IS NOT NULL DROP TABLE ${table}`)
      }
    })
    expect(out.serials).toEqual([1, 2])
    expect(out.bigserials).toEqual([1, 2])
    expect(out.row).toEqual(expectedRow)
    expect(out.plan).toEqual([])
    expect(out.warnings).toEqual([])
    expect(out.removals).toEqual([])
  })

  it.each([
    ["mysql", mysqlDialect, () => mysqlDriverInstance],
    ["mssql", mssqlDialect, () => mssqlDriverInstance],
  ] as const)(
    "%s: refuses a unique text column and an interval column before running SQL",
    async (_name, dialect, driver) => {
      const unique = sumak({
        dialect: dialect(),
        driver: driver(),
        schema: defineSchema({ tables: { t: { a: text().unique() } } }),
      })
      await expect(applyMigration(unique, {}, { t: { a: text().unique() } })).rejects.toThrow(
        UnsupportedDialectFeatureError,
      )
      const withInterval = { t: { a: interval() } }
      const db = sumak({
        dialect: dialect(),
        driver: driver(),
        schema: defineSchema({ tables: withInterval }),
      })
      expect(() => planMigration(db, {}, withInterval)).toThrow(UnsupportedDialectFeatureError)
    },
  )
})
