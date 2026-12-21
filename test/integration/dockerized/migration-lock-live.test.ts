import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { mssqlDialect } from "../../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import { pgDialect } from "../../../src/dialect/pg.ts"
import type { Dialect } from "../../../src/dialect/types.ts"
import type { Driver } from "../../../src/driver/types.ts"
import { mssqlDriver } from "../../../src/drivers/mssql.ts"
import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { pgDriver } from "../../../src/drivers/pg.ts"
import type { DbError } from "../../../src/errors.ts"
import { MigrationLockTimeoutError } from "../../../src/migrate/lock.ts"
import { applyMigration, MigrationStepError } from "../../../src/migrate/runner.ts"
import { integer } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
/** `LIVE_LOCKS=mysql:3307,mssql:1434,pg:5433`: the engines to run on and their ports. */
const targets = (env?.LIVE_LOCKS ?? "").split(",").filter((t) => t !== "")
const DATABASE = "sumak_locks"

interface Pool {
  readonly driver: Driver
  close(): Promise<void>
}

type Connect = (port: number, database?: string, max?: number) => Promise<Pool>

const connectPg: Connect = async (port, database = "postgres", max = 2) => {
  const { default: pg } = (await import("pg" as string)) as {
    default: { Pool: new (cfg: unknown) => any }
  }
  const pool = new pg.Pool({
    host: "127.0.0.1",
    port,
    user: "postgres",
    password: "sumak",
    database,
    max,
  })
  return { driver: pgDriver(pool), close: () => pool.end() }
}

const connectMysql: Connect = async (port, database, max = 2) => {
  const mysql2 = (await import("mysql2/promise" as string)) as { createPool: (cfg: unknown) => any }
  const pool = mysql2.createPool({
    host: "127.0.0.1",
    port,
    user: "root",
    password: "sumak",
    allowPublicKeyRetrieval: true,
    connectionLimit: max,
    ...(database === undefined ? {} : { database }),
  })
  return { driver: mysql2Driver(pool), close: () => pool.end() }
}

const connectMssql: Connect = async (port, database, max = 2) => {
  const mssql = (await import("mssql" as string)) as { ConnectionPool: new (cfg: unknown) => any }
  const pool = new mssql.ConnectionPool({
    server: "127.0.0.1",
    port,
    user: "SA",
    password: "SumakTest1!",
    database: database ?? "master",
    options: { trustServerCertificate: true, encrypt: false },
    pool: { max },
  })
  await pool.connect()
  return { driver: mssqlDriver(pool), close: () => pool.close() }
}

interface Engine {
  dialect: () => Dialect
  connect: Connect
  createDatabase: (admin: Driver) => Promise<unknown>
  /** Sent on every connection a migration runs on, before the migration. */
  session?: string
  /** Takes the migration lock for the session, as another deploy would. */
  hold: string
  release: string
  /** Read inside a transaction, keeps ALTER TABLE waiting. */
  block: string
  readWait: string
  code: (cause: any) => unknown
  timedOut: string | number
}

const mysql: Engine = {
  dialect: () => mysqlDialect(),
  connect: connectMysql,
  createDatabase: (admin) => admin.execute(`CREATE DATABASE IF NOT EXISTS ${DATABASE}`, []),
  hold: "SELECT GET_LOCK('sumak-migrate', 20)",
  release: "SELECT RELEASE_LOCK('sumak-migrate')",
  block: "SELECT * FROM lk_a1",
  readWait: "SELECT @@SESSION.lock_wait_timeout AS value",
  code: (cause) => cause.errno,
  timedOut: 1205,
}

const engines: Record<string, Engine> = {
  mysql,
  mariadb: { ...mysql, dialect: () => mysqlDialect({ flavor: "mariadb" }) },
  mssql: {
    dialect: () => mssqlDialect(),
    connect: connectMssql,
    createDatabase: (admin) =>
      admin.execute(`IF DB_ID('${DATABASE}') IS NULL CREATE DATABASE ${DATABASE}`, []),
    session: "SET LOCK_TIMEOUT 300",
    hold: "EXEC sp_getapplock @Resource = 'sumak-migrate', @LockMode = 'Exclusive', @LockOwner = 'Session'",
    release: "EXEC sp_releaseapplock @Resource = 'sumak-migrate', @LockOwner = 'Session'",
    block: "SELECT * FROM lk_a1 WITH (TABLOCKX, HOLDLOCK)",
    readWait: "SELECT @@LOCK_TIMEOUT AS value",
    code: (cause) => cause.number,
    timedOut: 1222,
  },
  pg: {
    dialect: () => pgDialect(),
    connect: connectPg,
    async createDatabase(admin) {
      const found = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [DATABASE])
      if (found.length === 0) await admin.execute(`CREATE DATABASE ${DATABASE}`, [])
    },
    hold: "SELECT pg_advisory_lock(hashtext('sumak-migrate'))",
    release: "SELECT pg_advisory_unlock(hashtext('sumak-migrate'))",
    block: "SELECT * FROM lk_a1",
    readWait: "SELECT current_setting('lock_timeout') AS value",
    code: (cause) => cause.code,
    timedOut: "55P03",
  },
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe.skipIf(targets.length > 0)("migration lock on live servers", () => {
  it.skip("needs LIVE_LOCKS", () => {})
})

for (const target of targets) {
  const [name, port] = target.split(":") as [string, string]
  const engine = engines[name]!
  const modes = engine.dialect().transactionalDdl ? [true, false] : [false]

  describe(`migration lock on ${name}`, () => {
    const pools: Pool[] = []
    const open = async (max?: number): Promise<Driver> => {
      const pool = await engine.connect(Number(port), DATABASE, max)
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
      await engine.createDatabase(admin.driver)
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

    it.each(modes)(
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

    const instance = (driver: Driver) =>
      sumak({ dialect: engine.dialect(), driver, schema: defineSchema({ tables: {} }) })
    const one = { lk_a1: { id: integer() } }

    it.each(modes)("gives up at lockTimeoutMs (transaction: %s)", async (transaction) => {
      await dropAll(pools[0]!.driver)
      const db = instance(await open())
      await pools[0]!.driver.pin!(async (other) => {
        await other.query(engine.hold, [])
        try {
          const started = Date.now()
          const error = await applyMigration(db, {}, one, {
            transaction,
            lockTimeoutMs: 1000,
          }).catch((e: unknown) => e)
          expect(error).toBeInstanceOf(MigrationLockTimeoutError)
          expect((error as Error).message).toBe(
            'could not take the migration lock "sumak-migrate" within 1000 ms',
          )
          expect((error as Error).cause).toBeUndefined()
          expect(Date.now() - started).toBeGreaterThan(900)
        } finally {
          await other.query(engine.release, [])
        }
      }, {})
      const { applied } = await applyMigration(db, {}, one, { transaction })
      expect(applied).toBe(1)
    })

    it.each(modes)(
      "a statement gives up at ddlLockTimeoutMs, and the session's own wait comes back (transaction: %s)",
      async (transaction) => {
        await dropAll(pools[0]!.driver)
        const driver = await open(1)
        const db = instance(driver)
        await applyMigration(db, {}, one)
        const before = await driver.query(engine.readWait, [])
        const two = { lk_a1: { id: integer(), n: integer() } }
        const alter = () => applyMigration(db, one, two, { transaction, ddlLockTimeoutMs: 1000 })
        await pools[0]!.driver.transaction!(async (other) => {
          await other.query(engine.block, [])
          const error = (await alter().catch((e: unknown) => e)) as MigrationStepError
          expect(error).toBeInstanceOf(MigrationStepError)
          expect(engine.code((error.cause as DbError).cause)).toBe(engine.timedOut)
        }, {})
        expect(await driver.query(engine.readWait, [])).toEqual(before)
        expect((await alter()).applied).toBe(1)
        expect(await driver.query(engine.readWait, [])).toEqual(before)
      },
    )

    it.runIf(name === "pg")(
      "a run that waits does not deadlock CREATE INDEX CONCURRENTLY of the one that has the lock",
      async () => {
        await dropAll(pools[0]!.driver)
        await pools[0]!.driver.execute("CREATE TABLE lk_b1 (id integer)", [])
        const waiting = await Promise.all(
          modes.map(async (transaction) => ({ transaction, db: instance(await open()) })),
        )
        const runs: Promise<unknown>[] = []
        await pools[0]!.driver.pin!(async (conn) => {
          await conn.query(engine.hold, [])
          for (const { db, transaction } of waiting) {
            const table = `lk_${transaction ? "a1" : "a2"}`
            runs.push(applyMigration(db, {}, { [table]: { id: integer() } }, { transaction }))
          }
          await sleep(1000)
          await conn.execute("CREATE INDEX CONCURRENTLY lk_b1_ix ON lk_b1 (id)", [])
          await conn.query(engine.release, [])
        }, {})
        await Promise.all(runs)
      },
    )
  })
}
