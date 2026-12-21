import { mssqlDialect } from "../../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import { pgDialect } from "../../../src/dialect/pg.ts"
import type { Dialect } from "../../../src/dialect/types.ts"
import type { Driver } from "../../../src/driver/types.ts"
import { mssqlDriver } from "../../../src/drivers/mssql.ts"
import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { pgDriver } from "../../../src/drivers/pg.ts"
import type { PgCopyFrom, PgCursorConstructor, PgDriverOptions } from "../../../src/drivers/pg.ts"

export type EngineName = "pg" | "mysql" | "mariadb" | "mssql"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env

export const enabled = env?.INTEGRATION_DB === "1"

/** The engines `LIVE_ENGINES` names, of those a test is for. */
export function enginesOf(...supported: EngineName[]): EngineName[] {
  const wanted = (env?.LIVE_ENGINES ?? "pg,mysql,mssql").split(",")
  return supported.filter((name) => wanted.includes(name))
}

export interface LiveEngine {
  readonly dialect: Dialect
  /** Holds two connections at most. */
  readonly driver: Driver
  /** Runs a statement on a connection of its own, outside the driver's pool. */
  readonly admin: (sql: string) => Promise<Record<string, unknown>[]>
  readonly close: () => Promise<void>
}

const CONNECTIONS = 2

/** The option every adapter with connections has. */
interface OwnOptions {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  init?(connection: any): unknown
}

async function openPg(database: string, options: PgDriverOptions = {}): Promise<LiveEngine> {
  const { default: pg } = (await import("pg" as string)) as {
    default: { Pool: new (cfg: unknown) => any }
  }
  const { default: Cursor } = (await import("pg-cursor" as string)) as {
    default: PgCursorConstructor
  }
  const { from: copyFrom } = (await import("pg-copy-streams" as string)) as { from: PgCopyFrom }
  const config = {
    host: "127.0.0.1",
    port: Number(env?.LIVE_PG_PORT ?? 5433),
    user: "postgres",
    password: "sumak",
  }
  const root = new pg.Pool({ ...config, database: "postgres" })
  const known = await root.query("SELECT 1 FROM pg_database WHERE datname = $1", [database])
  if (known.rows.length === 0) await root.query(`CREATE DATABASE ${database}`)
  await root.end()
  const admin = new pg.Pool({ ...config, database, max: 1 })
  const pool = new pg.Pool({ ...config, database, max: CONNECTIONS })
  return {
    dialect: pgDialect(),
    driver: pgDriver(pool, { cursor: Cursor, copyFrom, ...options }),
    admin: async (sql) => (await admin.query(sql)).rows,
    close: async () => {
      await pool.end()
      await admin.end()
    },
  }
}

async function openMysql(
  database: string,
  port: number,
  flavor: "mysql" | "mariadb",
  options: OwnOptions = {},
): Promise<LiveEngine> {
  const mysql2 = (await import("mysql2/promise" as string)) as {
    createPool: (cfg: unknown) => any
    createConnection: (cfg: unknown) => Promise<any>
  }
  const config = {
    host: "127.0.0.1",
    port,
    user: "root",
    password: "sumak",
    allowPublicKeyRetrieval: true,
  }
  const root = await mysql2.createConnection(config)
  await root.query(`CREATE DATABASE IF NOT EXISTS ${database}`)
  await root.end()
  const admin = await mysql2.createConnection({ ...config, database })
  const pool = mysql2.createPool({ ...config, database, connectionLimit: CONNECTIONS })
  return {
    dialect: mysqlDialect({ flavor }),
    driver: mysql2Driver(pool, {
      cancelConnection: () => mysql2.createConnection(config),
      ...options,
    }),
    admin: async (sql) => {
      const [rows] = await admin.query(sql)
      return Array.isArray(rows) ? rows : []
    },
    close: async () => {
      await pool.end()
      await admin.end()
    },
  }
}

async function openMssql(database: string, options: OwnOptions = {}): Promise<LiveEngine> {
  const mssql = (await import("mssql" as string)) as { ConnectionPool: new (cfg: unknown) => any }
  const config = {
    server: "127.0.0.1",
    port: Number(env?.LIVE_MSSQL_PORT ?? 1434),
    user: "SA",
    password: "SumakTest1!",
    options: { trustServerCertificate: true, encrypt: false },
  }
  const master = new mssql.ConnectionPool({ ...config, database: "master" })
  await master.connect()
  await master.request().query(`IF DB_ID('${database}') IS NULL CREATE DATABASE ${database}`)
  await master.close()
  const admin = new mssql.ConnectionPool({ ...config, database, pool: { max: 1 } })
  const pool = new mssql.ConnectionPool({ ...config, database, pool: { max: CONNECTIONS } })
  await admin.connect()
  await pool.connect()
  return {
    dialect: mssqlDialect(),
    driver: mssqlDriver(pool, options),
    admin: async (sql) => (await admin.request().query(sql)).recordset ?? [],
    close: async () => {
      await pool.close()
      await admin.close()
    },
  }
}

/** Opens `name` on a database of the test file's own, which stays for the next run. */
export function openEngine(
  name: EngineName,
  database: string,
  options?: PgDriverOptions,
): Promise<LiveEngine> {
  const init: OwnOptions = options?.init ? { init: options.init } : {}
  switch (name) {
    case "pg":
      return openPg(database, options)
    case "mysql":
      return openMysql(database, Number(env?.LIVE_MYSQL_PORT ?? 3307), "mysql", init)
    case "mariadb":
      return openMysql(database, Number(env?.LIVE_MARIADB_PORT ?? 3308), "mariadb", init)
    case "mssql":
      return openMssql(database, init)
  }
}
