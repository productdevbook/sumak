import { afterAll, beforeAll, describe } from "vitest"

import { mssqlDialect } from "../../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import { pgDialect } from "../../../src/dialect/pg.ts"
import { mssqlDriver } from "../../../src/drivers/mssql.ts"
import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { pgDriver } from "../../../src/drivers/pg.ts"
import { jsonRelationCases } from "../../helpers/json-relations.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"
const DATABASE = "sumak_json_from"

let mysqlPool: any
let mssqlPool: any
let pgPool: any

beforeAll(async () => {
  if (!enabled) return
  const mysql2 = (await import("mysql2/promise" as string)) as { createPool: (cfg: unknown) => any }
  const mysqlConfig = {
    host: "127.0.0.1",
    port: Number(env?.LIVE_MYSQL_PORT ?? 3307),
    user: "root",
    password: "sumak",
    allowPublicKeyRetrieval: true,
    connectionLimit: 1,
  }
  const admin = mysql2.createPool(mysqlConfig)
  await admin.query(`CREATE DATABASE IF NOT EXISTS ${DATABASE}`)
  await admin.end()
  mysqlPool = mysql2.createPool({ ...mysqlConfig, database: DATABASE })

  const mssql = (await import("mssql" as string)) as { ConnectionPool: new (cfg: unknown) => any }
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

  const pg = (await import("pg" as string)) as { default: { Pool: new (cfg: unknown) => any } }
  pgPool = new pg.default.Pool({
    host: "127.0.0.1",
    port: Number(env?.LIVE_PG_PORT ?? 5433),
    user: "postgres",
    password: "sumak",
    max: 1,
  })
})

afterAll(async () => {
  await mysqlPool?.query(`DROP DATABASE IF EXISTS ${DATABASE}`)
  await mysqlPool?.end()
  await mssqlPool?.close()
  await pgPool?.end()
})

describe.skipIf(!enabled)("nested rows on MySQL", () => {
  jsonRelationCases("mysql", async () => ({
    dialect: mysqlDialect(),
    driver: mysql2Driver(mysqlPool),
  }))
})

describe.skipIf(!enabled)("nested rows on SQL Server", () => {
  jsonRelationCases("mssql", async () => ({
    dialect: mssqlDialect(),
    driver: mssqlDriver(mssqlPool),
  }))
})

describe.skipIf(!enabled)("nested rows on node-postgres", () => {
  jsonRelationCases("pg", async () => ({ dialect: pgDialect(), driver: pgDriver(pgPool) }))
})
