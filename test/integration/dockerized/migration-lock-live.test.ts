import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { mssqlDialect } from "../../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import type { Dialect } from "../../../src/dialect/types.ts"
import type { Driver } from "../../../src/driver/types.ts"
import { mssqlDriver } from "../../../src/drivers/mssql.ts"
import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { applyMigration } from "../../../src/migrate/runner.ts"
import { integer } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
/** `LIVE_LOCKS=mysql:3307,mssql:1434`: the engines to run on and their ports. */
const targets = (env?.LIVE_LOCKS ?? "").split(",").filter((t) => t !== "")
const DATABASE = "sumak_locks"

interface Pool {
  readonly driver: Driver
  close(): Promise<void>
}

const connectMysql = async (port: number, database: string | undefined): Promise<Pool> => {
  const mysql2 = (await import("mysql2/promise" as string)) as { createPool: (cfg: unknown) => any }
  const pool = mysql2.createPool({
    host: "127.0.0.1",
    port,
    user: "root",
    password: "sumak",
    allowPublicKeyRetrieval: true,
    connectionLimit: 2,
    ...(database === undefined ? {} : { database }),
  })
  return { driver: mysql2Driver(pool), close: () => pool.end() }
}

const connectMssql = async (port: number, database: string | undefined): Promise<Pool> => {
  const mssql = (await import("mssql" as string)) as { ConnectionPool: new (cfg: unknown) => any }
  const pool = new mssql.ConnectionPool({
    server: "127.0.0.1",
    port,
    user: "SA",
    password: "SumakTest1!",
    database: database ?? "master",
    options: { trustServerCertificate: true, encrypt: false },
    pool: { max: 2 },
  })
  await pool.connect()
  return { driver: mssqlDriver(pool), close: () => pool.close() }
}

const engines: Record<
  string,
  {
    dialect: () => Dialect
    connect: (port: number, database?: string) => Promise<Pool>
    create: string
    /** Sent on every connection a migration runs on, before the migration. */
    session?: string
  }
> = {
  mysql: {
    dialect: () => mysqlDialect(),
    connect: connectMysql,
    create: `CREATE DATABASE IF NOT EXISTS ${DATABASE}`,
  },
  mariadb: {
    dialect: () => mysqlDialect({ flavor: "mariadb" }),
    connect: connectMysql,
    create: `CREATE DATABASE IF NOT EXISTS ${DATABASE}`,
  },
  mssql: {
    dialect: () => mssqlDialect(),
    connect: connectMssql,
    create: `IF DB_ID('${DATABASE}') IS NULL CREATE DATABASE ${DATABASE}`,
    session: "SET LOCK_TIMEOUT 300",
  },
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe.skipIf(targets.length > 0)("migration lock on live servers", () => {
  it.skip("needs LIVE_LOCKS", () => {})
})

for (const target of targets) {
  const [name, port] = target.split(":") as [string, string]
  const engine = engines[name]!

  describe(`migration lock on ${name}`, () => {
    const pools: Pool[] = []
    const open = async (): Promise<Driver> => {
      const pool = await engine.connect(Number(port), DATABASE)
      pools.push(pool)
      return pool.driver
    }
    const dropAll = async (driver: Driver): Promise<void> => {
      for (const table of ["lk_a1", "lk_a2", "lk_b1", "lk_b2"]) {
        await driver.execute(`DROP TABLE IF EXISTS ${table}`, [])
      }
    }

    beforeAll(async () => {
      const admin = await engine.connect(Number(port))
      await admin.driver.execute(engine.create, [])
      await admin.close()
      await dropAll(await open())
    })

    afterAll(async () => {
      if (pools[0]) await dropAll(pools[0].driver)
      for (const pool of pools) await pool.close()
    })

    /** Records each step of a migration on the connection it runs on and makes it slow. */
    const slowSteps = (driver: Driver, runner: string, log: string[]): Driver => {
      const on = (conn: Driver): Driver => ({
        ...conn,
        async execute(sql, params, options) {
          const step = sql.startsWith("CREATE TABLE")
          if (step) log.push(runner)
          const result = await conn.execute(sql, params, options)
          if (step) await sleep(600)
          return result
        },
      })
      const prepared =
        <T>(fn: (conn: Driver) => Promise<T>) =>
        async (conn: Driver): Promise<T> => {
          if (engine.session) await conn.execute(engine.session, [])
          return fn(on(conn))
        }
      return {
        ...driver,
        transaction: (fn, options) => driver.transaction!(prepared(fn), options),
        pin: (fn, options) => driver.pin!(prepared(fn), options),
      }
    }

    it.each(name === "mssql" ? [true, false] : [false])(
      "two runs at once never run steps at the same time (transaction: %s)",
      async (transaction) => {
        await dropAll(pools[0]!.driver)
        const log: string[] = []
        const run = async (runner: "a" | "b"): Promise<void> => {
          const db = sumak({
            dialect: engine.dialect(),
            driver: slowSteps(await open(), runner, log),
            schema: defineSchema({ tables: {} }),
          })
          const tables = {
            [`lk_${runner}1`]: { id: integer() },
            [`lk_${runner}2`]: { id: integer() },
          }
          await applyMigration(db, {}, tables, { transaction })
        }
        await Promise.all([run("a"), run("b")])
        expect(["a a b b", "b b a a"]).toContain(log.join(" "))
      },
    )
  })
}
