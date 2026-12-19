import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { mssqlDialect } from "../../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import type { Driver } from "../../../src/driver/types.ts"
import { mssqlDriver } from "../../../src/drivers/mssql.ts"
import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { readLiveSchema } from "../../../src/migrate/live.ts"
import { applyMigration, planMigration } from "../../../src/migrate/runner.ts"
import { multiTenant } from "../../../src/plugin/factories.ts"
import { integer, text } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { defineTable } from "../../../src/schema/table.ts"
import { sumak } from "../../../src/sumak.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"
const HOME = "sumak_catalog_home"
const OTHER = "sumak_catalog_other"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    orders: { orderId: integer().primaryKey(), noteText: text() },
    invoices: defineTable(
      "invoices",
      {
        invoiceId: integer().primaryKey(),
        orderId: integer(),
        tenantId: integer(),
        totalDue: integer(),
      },
      { catalog: OTHER },
    ),
  },
})

const CREATE_INVOICES = "(invoice_id int PRIMARY KEY, order_id int, tenant_id int, total_due int)"

let mysqlPool: any
let mssqlPool: any
let mysql: Driver
let mssql: Driver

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
  for (const name of [HOME, OTHER]) {
    await admin.query(`DROP DATABASE IF EXISTS ${name}`)
    await admin.query(`CREATE DATABASE ${name}`)
  }
  await admin.query(`CREATE TABLE ${OTHER}.invoices ${CREATE_INVOICES}`)
  await admin.end()
  mysqlPool = mysql2.createPool({ ...config, database: HOME })
  mysql = mysql2Driver(mysqlPool)

  const client = (await import("mssql" as string)) as { ConnectionPool: new (cfg: unknown) => any }
  const mssqlConfig = {
    server: "127.0.0.1",
    port: Number(env?.LIVE_MSSQL_PORT ?? 1434),
    user: "SA",
    password: "SumakTest1!",
    options: { trustServerCertificate: true, encrypt: false },
  }
  const master = new client.ConnectionPool({ ...mssqlConfig, database: "master" })
  await master.connect()
  for (const name of [HOME, OTHER]) {
    await master.request().query(`IF DB_ID('${name}') IS NOT NULL DROP DATABASE ${name}`)
    await master.request().query(`CREATE DATABASE ${name}`)
  }
  await master.request().query(`CREATE TABLE ${OTHER}.dbo.invoices ${CREATE_INVOICES}`)
  await master.close()
  mssqlPool = new client.ConnectionPool({ ...mssqlConfig, database: HOME, pool: { max: 1 } })
  await mssqlPool.connect()
  mssql = mssqlDriver(mssqlPool)
})

afterAll(async () => {
  if (!enabled) return
  await mysqlPool?.end()
  await mssqlPool?.close()
})

describe.skipIf(!enabled)("a table in another database", () => {
  it.each([
    ["mysql", () => ({ dialect: mysqlDialect(), driver: mysql })],
    ["mssql", () => ({ dialect: mssqlDialect(), driver: mssql })],
  ] as const)("%s: is queried and written there and never migrated", async (_name, open) => {
    const db = sumak({ ...open(), schema })
    await applyMigration(db, {}, schema)
    const live = await readLiveSchema(db, schema)
    expect(live.removals).toEqual([])
    expect(planMigration(db, live.before, schema).steps).toEqual([])

    await db
      .insertInto("orders")
      .values([{ orderId: 1, noteText: "a" }, { orderId: 2 }])
      .exec()
    await db
      .insertInto("invoices")
      .values([
        { invoiceId: 10, orderId: 1, tenantId: 1, totalDue: 5 },
        { invoiceId: 20, orderId: 2, tenantId: 2, totalDue: 7 },
      ])
      .exec()

    const joined = await db
      .selectFrom("orders")
      .innerJoin("invoices", ({ orders, invoices }) => orders.orderId.eq(invoices.orderId))
      .select(({ orders, invoices }) => ({ id: orders.orderId, due: invoices.totalDue }))
      .orderBy(({ orders }) => orders.orderId)
      .many()
    expect(joined).toEqual([
      { id: 1, due: 5 },
      { id: 2, due: 7 },
    ])

    const tenant = sumak({
      ...open(),
      schema,
      plugins: [multiTenant({ tables: ["invoices"], column: "tenantId", tenantId: 1 })],
    })
    expect(await tenant.selectFrom("invoices").select("invoiceId").many()).toEqual([
      { invoiceId: 10 },
    ])
    await tenant.update("invoices").set({ totalDue: 0 }).allRows().exec()
    await tenant.deleteFrom("invoices").allRows().exec()
    expect(await db.selectFrom("invoices").selectAll().many()).toEqual([
      { invoiceId: 20, orderId: 2, tenantId: 2, totalDue: 7 },
    ])
  })
})
