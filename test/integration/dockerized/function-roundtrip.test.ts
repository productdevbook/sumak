import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { mssqlDialect } from "../../../src/dialect/mssql.ts"
import { UnsupportedDialectFeatureError } from "../../../src/errors.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"
import {
  FN_CASES,
  FN_FIXTURES,
  FN_TABLES,
  compileCase,
  normalizeRows,
} from "../../helpers/function-cases.ts"
import { FN_EXPECTED } from "../../helpers/function-expected.ts"
import { liveMssqlDialect, liveMysqlDialect, liveVersions } from "../../helpers/live-server.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"
const DATABASE = "sumak_live_functions"

const mysqlDb = sumak({ dialect: liveMysqlDialect(), schema: defineSchema({ tables: FN_TABLES }) })
const mssqlDb = sumak({
  dialect: liveVersions.mssql === undefined ? mssqlDialect({ version: 2022 }) : liveMssqlDialect(),
  schema: defineSchema({ tables: FN_TABLES }),
})

let mysqlPool: any
let mssqlPool: any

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
  for (const statement of FN_FIXTURES.mysql) await mysqlPool.query(statement)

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
  for (const statement of FN_FIXTURES.mssql) await mssqlPool.request().batch(statement)
})

afterAll(async () => {
  await mysqlPool?.end()
  await mssqlPool?.close()
})

describe.skipIf(!enabled)("function SQL runs on MySQL", () => {
  it.each(FN_CASES.filter((c) => !c.liveSkip?.includes("mysql")).map((c) => [c.id, c] as const))(
    "%s",
    async (id, c) => {
      const expected = FN_EXPECTED[id]!.mysql
      if ("unsupported" in expected) return
      const { sql, params } = compileCase(mysqlDb, c)
      const [rows] = await mysqlPool.query(sql, [...params])
      if (expected.value) expect(normalizeRows(c, rows)).toEqual(expected.value)
    },
  )
})

describe.skipIf(!enabled)("function SQL runs on SQL Server", () => {
  it.each(FN_CASES.filter((c) => !c.liveSkip?.includes("mssql")).map((c) => [c.id, c] as const))(
    "%s",
    async (id, c) => {
      const expected = FN_EXPECTED[id]!.mssql
      if ("unsupported" in expected) return
      if (c.feature !== undefined && !mssqlDb.dialect.supports(c.feature)) {
        expect(() => compileCase(mssqlDb, c)).toThrow(UnsupportedDialectFeatureError)
        return
      }
      const { sql, params } = compileCase(mssqlDb, c)
      const request = mssqlPool.request()
      params.forEach((p, i) => request.input(`p${i}`, p))
      const result = await request.query(sql)
      if (expected.value) expect(normalizeRows(c, result.recordset)).toEqual(expected.value)
    },
  )
})
