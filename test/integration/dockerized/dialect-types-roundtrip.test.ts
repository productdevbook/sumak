import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { mssqlDialect } from "../../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import type { Driver } from "../../../src/driver/types.ts"
import { mssqlDriver } from "../../../src/drivers/mssql.ts"
import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { readLiveSchema } from "../../../src/migrate/live.ts"
import { applyMigration, planMigration } from "../../../src/migrate/runner.ts"
import { datetime2, money, nvarchar } from "../../../src/mssql.ts"
import { decimal, mediumint, tinyint, year } from "../../../src/mysql.ts"
import { integer, serial, text, timestamp } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"
const DATABASE = "sumak_dialect_types"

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
  await mysqlPool?.query("DROP TABLE IF EXISTS dt_things")
  await mysqlPool?.end()
  await mssqlPool?.request().query("DROP TABLE IF EXISTS dt_things")
  await mssqlPool?.close()
})

const mysqlSchema = (statuses: [string, ...string[]]) =>
  defineSchema({
    casing: "snake_case",
    tables: {
      dt_things: {
        id: serial().primaryKey(),
        smallLevel: tinyint({ unsigned: true }).notNull(),
        midCount: mediumint({ unsigned: true }).notNull(),
        unitPrice: decimal(20, 6).notNull(),
        madeYear: year(),
        madeAt: timestamp().notNull(),
        thingStatus: text().oneOf(statuses).notNull(),
      },
    },
  })

describe.skipIf(!enabled)("MySQL types against a real server", () => {
  const first = mysqlSchema(["draft", "it's", "50%", "a\\b"])
  const dbOf = (schema: ReturnType<typeof mysqlSchema>) =>
    sumak({ dialect: mysqlDialect(), schema, driver: mysqlDriverInstance })

  it("creates the table and round trips the edge values", async () => {
    await mysqlPool.query("DROP TABLE IF EXISTS dt_things")
    const db = dbOf(first)
    await applyMigration(db, {}, first)
    await db
      .insertInto("dt_things")
      .values([
        {
          smallLevel: 0,
          midCount: 0,
          unitPrice: "-99999999999999.999999",
          madeYear: 1901,
          madeAt: new Date("2024-01-02T03:04:05.678Z"),
          thingStatus: "it's",
        },
        {
          smallLevel: 255,
          midCount: 16777215,
          unitPrice: "99999999999999.999999",
          madeYear: 2155,
          madeAt: new Date("1970-01-01T00:00:01.000Z"),
          thingStatus: "a\\b",
        },
      ])
      .exec()
    const rows = await db
      .selectFrom("dt_things")
      .select("smallLevel", "midCount", "unitPrice", "madeYear", "madeAt", "thingStatus")
      .orderBy("id")
      .many()
    expect(rows[0]).toMatchObject({
      smallLevel: 0,
      midCount: 0,
      unitPrice: "-99999999999999.999999",
      madeYear: 1901,
      thingStatus: "it's",
    })
    expect(rows[0]!.madeAt.toISOString()).toBe("2024-01-02T03:04:05.678Z")
    expect(rows[1]).toMatchObject({
      smallLevel: 255,
      midCount: 16777215,
      unitPrice: "99999999999999.999999",
      thingStatus: "a\\b",
    })
  })

  it("prints datetime(6) and stores the value in UTC under a non-UTC session time zone", async () => {
    const conn = await mysqlPool.getConnection()
    try {
      await conn.query("SET time_zone = '+05:00'")
      await conn.query("DELETE FROM dt_things")
      const db = sumak({
        dialect: mysqlDialect(),
        schema: first,
        driver: mysql2Driver(conn as never),
      })
      await db
        .insertInto("dt_things")
        .values({
          smallLevel: 1,
          midCount: 1,
          unitPrice: "1",
          madeAt: new Date("2024-06-01T12:00:00.123Z"),
          thingStatus: "draft",
        })
        .exec()
      const [stored] = await conn.query(
        "SELECT DATE_FORMAT(made_at, '%Y-%m-%d %H:%i:%s.%f') AS v FROM dt_things",
      )
      expect(stored[0].v).toBe("2024-06-01 12:00:00.123000")
      const [shape] = await conn.query(
        "SELECT column_type AS t FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'dt_things' AND column_name = 'made_at'",
      )
      expect(shape[0].t).toBe("datetime(6)")
    } finally {
      await conn.query("SET time_zone = SYSTEM")
      conn.release()
    }
  })

  it("the database refuses a value outside the unsigned range and an unlisted status", async () => {
    await expect(
      mysqlPool.query(
        "INSERT INTO dt_things (small_level, mid_count, unit_price, made_at, thing_status) VALUES (256, 1, 1, NOW(6), 'draft')",
      ),
    ).rejects.toThrow()
    await expect(
      mysqlPool.query(
        "INSERT INTO dt_things (small_level, mid_count, unit_price, made_at, thing_status) VALUES (1, 1, 1, NOW(6), 'gone')",
      ),
    ).rejects.toThrow()
  })

  it("a live read of what the schema made plans no step", async () => {
    const db = dbOf(first)
    const live = await readLiveSchema(db, first)
    expect(planMigration(db, live.before, first).steps).toEqual([])
  })

  it("adding an enum value is a MODIFY that keeps the rows", async () => {
    const next = mysqlSchema(["draft", "it's", "50%", "a\\b", "shipped"])
    const db = dbOf(next)
    const live = await readLiveSchema(db, next)
    const plan = planMigration(db, live.before, next)
    expect(plan.steps).toHaveLength(1)
    expect(plan.steps[0]!.sql).toContain("MODIFY COLUMN `thing_status` enum(")
    expect(plan.hasDestructiveSteps).toBe(false)
    await applyMigration(db, live.before, next)
    await db
      .insertInto("dt_things")
      .values({
        smallLevel: 2,
        midCount: 2,
        unitPrice: "2",
        madeAt: new Date("2024-06-02T00:00:00.000Z"),
        thingStatus: "shipped",
      })
      .exec()
    const again = await readLiveSchema(db, next)
    expect(planMigration(db, again.before, next).steps).toEqual([])
  })

  it("a TIMESTAMP column against timestamp() plans one MODIFY and a warning", async () => {
    await mysqlPool.query("DROP TABLE IF EXISTS dt_legacy, dt_things")
    await mysqlPool.query("CREATE TABLE dt_legacy (id int PRIMARY KEY, made_at timestamp NULL)")
    const schema = defineSchema({
      tables: { dt_legacy: { id: integer().primaryKey(), made_at: timestamp() } },
    })
    const db = sumak({ dialect: mysqlDialect(), schema, driver: mysqlDriverInstance })
    const live = await readLiveSchema(db, schema)
    const plan = planMigration(db, live.before, schema)
    expect(plan.steps.map((s) => s.sql)).toEqual([
      "ALTER TABLE `dt_legacy` MODIFY COLUMN `made_at` datetime(6)",
    ])
    expect(live.warnings.join("\n")).toContain("SET time_zone = '+00:00'")
    await mysqlPool.query("DROP TABLE dt_legacy")
  })
})

const mssqlSchema = (statuses: [string, ...string[]]) =>
  defineSchema({
    casing: "snake_case",
    tables: {
      dt_things: {
        id: serial().primaryKey(),
        shortName: nvarchar(20).notNull(),
        madeAt: datetime2(3).notNull(),
        unitCost: money().notNull(),
        thingStatus: text().oneOf(statuses).notNull(),
      },
    },
  })

describe.skipIf(!enabled)("SQL Server types against a real server", () => {
  const first = mssqlSchema(["draft", "it's", "50%", "a\\b"])
  const dbOf = (schema: ReturnType<typeof mssqlSchema>) =>
    sumak({ dialect: mssqlDialect(), schema, driver: mssqlDriverInstance })

  it("creates the table and round trips unicode, datetime2(3) and money", async () => {
    await mssqlPool.request().query("DROP TABLE IF EXISTS dt_things")
    const db = dbOf(first)
    await applyMigration(db, {}, first)
    await db
      .insertInto("dt_things")
      .values({
        shortName: "日本語 ñ 😀",
        madeAt: new Date("2024-01-02T03:04:05.678Z"),
        unitCost: "1234.5678",
        thingStatus: "a\\b",
      })
      .exec()
    const row = await db
      .selectFrom("dt_things")
      .select("shortName", "madeAt", "unitCost", "thingStatus")
      .one()
    expect(row.shortName).toBe("日本語 ñ 😀")
    expect(row.madeAt.toISOString()).toBe("2024-01-02T03:04:05.678Z")
    expect(row.unitCost).toBe("1234.5678")
    expect(row.thingStatus).toBe("a\\b")
  })

  it("the database enforces the length and the list", async () => {
    const insert = (name: string, status: string) =>
      mssqlPool
        .request()
        .query(
          `INSERT INTO dt_things (short_name, made_at, unit_cost, thing_status) VALUES (N'${name}', SYSUTCDATETIME(), 1, N'${status}')`,
        )
    await expect(insert("x".repeat(21), "draft")).rejects.toThrow()
    await expect(insert("ok", "gone")).rejects.toThrow()
  })

  it("a live read of what the schema made plans no step", async () => {
    const db = dbOf(first)
    const live = await readLiveSchema(db, first)
    expect(planMigration(db, live.before, first).steps).toEqual([])
  })

  it("adding a value drops and adds the CHECK, and the new value is accepted", async () => {
    const next = mssqlSchema(["draft", "it's", "50%", "a\\b", "shipped"])
    const db = dbOf(next)
    const live = await readLiveSchema(db, next)
    const plan = planMigration(db, live.before, next)
    expect(plan.steps.map((s) => s.sql.split(" ").slice(0, 5).join(" "))).toEqual([
      "ALTER TABLE [dt_things] DROP CONSTRAINT",
      "ALTER TABLE [dt_things] ADD CONSTRAINT",
    ])
    expect(plan.hasDestructiveSteps).toBe(false)
    await applyMigration(db, live.before, next)
    await db
      .insertInto("dt_things")
      .values({
        shortName: "n",
        madeAt: new Date("2024-06-02T00:00:00.000Z"),
        unitCost: "2",
        thingStatus: "shipped",
      })
      .exec()
    const again = await readLiveSchema(db, next)
    expect(planMigration(db, again.before, next).steps).toEqual([])
  })
})
