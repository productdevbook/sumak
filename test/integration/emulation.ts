import { describe, expect } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { mssqlDriver } from "../../src/drivers/mssql.ts"
import { mysql2Driver } from "../../src/drivers/mysql2.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

/**
 * An emulation is right when the engine returns what PostgreSQL returns for the same query: these
 * helpers open PGlite and the live servers named in `LIVE_ENGINES`, each on a database of its own.
 */
export type LiveEngine = "mysql" | "mariadb" | "mssql"

export interface Live {
  readonly db: any
  exec(...statements: string[]): Promise<void>
  close(): Promise<void>
}

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env

/** `LIVE_ENGINES` lists the servers that run; nothing is live unless `INTEGRATION_DB` is 1. */
const running = env?.INTEGRATION_DB === "1" ? (env.LIVE_ENGINES ?? "mysql,mssql").split(",") : []

/** One suite per engine; the ones whose server does not run are reported as skipped. */
export function describeLive(
  name: string,
  engines: readonly LiveEngine[],
  suite: (engine: LiveEngine) => void,
): void {
  for (const engine of engines) {
    describe.skipIf(!running.includes(engine))(`${name} on ${engine}`, () => suite(engine))
  }
}

/** The engine returns the rows PostgreSQL returns, in the same order. */
export async function expectSameRows(
  engine: Live,
  pg: Live,
  query: (db: any) => { many(): Promise<unknown[]> },
): Promise<void> {
  const [got, want] = [await query(engine.db).many(), await query(pg.db).many()]
  expect(want.length).toBeGreaterThan(0)
  expect(got).toEqual(want)
}

export async function openPglite(schema: any): Promise<Live> {
  const pg = await sharedPglite()
  return {
    db: sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema }),
    exec: async (...statements) => {
      for (const statement of statements) await pg.exec(statement)
    },
    close: async () => {},
  }
}

export async function openSqlite(schema: any): Promise<Live> {
  const Database = ((await import("better-sqlite3" as string)) as any).default
  const lite = new Database(":memory:")
  return {
    db: sumak({ dialect: sqliteDialect(), driver: betterSqlite3Driver(lite), schema }),
    exec: async (...statements) => {
      for (const statement of statements) lite.exec(statement)
    },
    close: async () => {
      lite.close()
    },
  }
}

export async function openLive(
  engine: LiveEngine,
  database: string,
  schema: any,
  options?: any,
): Promise<Live> {
  return engine === "mssql"
    ? openMssql(database, schema, options)
    : openMysql(engine, database, schema, options)
}

async function openMysql(
  engine: "mysql" | "mariadb",
  database: string,
  schema: any,
  options?: any,
): Promise<Live> {
  const mysql2 = (await import("mysql2/promise" as string)) as { createPool: (cfg: any) => any }
  const config = {
    host: "127.0.0.1",
    port:
      engine === "mysql"
        ? Number(env?.LIVE_MYSQL_PORT ?? 3307)
        : Number(env?.LIVE_MARIADB_PORT ?? 3308),
    user: "root",
    password: "sumak",
    allowPublicKeyRetrieval: true,
    connectionLimit: 1,
  }
  const admin = mysql2.createPool(config)
  await admin.query(`DROP DATABASE IF EXISTS ${database}`)
  await admin.query(
    `CREATE DATABASE ${database} CHARACTER SET utf8mb4 COLLATE ${engine === "mysql" ? "utf8mb4_0900_ai_ci" : "utf8mb4_general_ci"}`,
  )
  await admin.end()
  const pool = mysql2.createPool({ ...config, database })
  return {
    db: sumak({
      dialect: mysqlDialect(
        engine === "mysql" ? options : { flavor: "mariadb", version: "10.11", ...options },
      ),
      driver: mysql2Driver(pool),
      schema,
    }),
    exec: async (...statements) => {
      for (const statement of statements) await pool.query(statement)
    },
    close: async () => {
      await pool.query(`DROP DATABASE IF EXISTS ${database}`)
      await pool.end()
    },
  }
}

async function openMssql(database: string, schema: any, options?: any): Promise<Live> {
  const mssql = (await import("mssql" as string)) as any
  const config = {
    server: "127.0.0.1",
    port: Number(env?.LIVE_MSSQL_PORT ?? 1434),
    user: "SA",
    password: "SumakTest1!",
    options: { trustServerCertificate: true, encrypt: false },
  }
  const drop = `IF DB_ID('${database}') IS NOT NULL BEGIN ALTER DATABASE ${database} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${database} END`
  const inMaster = async (...statements: string[]) => {
    const master = new mssql.ConnectionPool({ ...config, database: "master" })
    await master.connect()
    for (const statement of statements) await master.request().batch(statement)
    await master.close()
  }
  await inMaster(drop, `CREATE DATABASE ${database}`)
  const pool = new mssql.ConnectionPool({ ...config, database, pool: { max: 1 } })
  await pool.connect()
  return {
    db: sumak({
      dialect: mssqlDialect(options),
      driver: mssqlDriver(pool, { types: mssql.default ?? mssql }),
      schema,
    }),
    exec: async (...statements) => {
      for (const statement of statements) await pool.request().batch(statement)
    },
    close: async () => {
      await pool.close()
      await inMaster(drop)
    },
  }
}
