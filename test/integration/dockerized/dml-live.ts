import { PGlite } from "@electric-sql/pglite"

import { mssqlDialect } from "../../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import { pgDialect } from "../../../src/dialect/pg.ts"
import { mssqlDriver } from "../../../src/drivers/mssql.ts"
import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { sumak } from "../../../src/sumak.ts"
import { tablesOf } from "../dml-scenarios.ts"
import { pgliteDriver } from "../pglite-driver.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env

export const live = env?.INTEGRATION_DB === "1"
/** The MariaDB job runs one server, on the port it names here. */
export const mariadbJob = env?.SUMAK_UPSERT_PORT !== undefined

export interface Engine {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any
  t: ReturnType<typeof tablesOf>["t"]
  close(): Promise<void>
}

export async function openPglite(prefix: string): Promise<Engine> {
  const { t, schema, create } = tablesOf(prefix)
  const pg = new PGlite()
  for (const statement of create) await pg.exec(statement)
  return {
    db: sumak({ dialect: pgDialect(), schema, driver: pgliteDriver(pg) }),
    t,
    close: () => pg.close(),
  }
}

export async function openMysql(prefix: string): Promise<Engine> {
  const { t, schema, create, drop } = tablesOf(prefix)
  const mysql2 = (await import("mysql2/promise" as string)) as {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    createPool: (config: unknown) => any
  }
  const pool = mysql2.createPool({
    host: "127.0.0.1",
    port: Number(env?.SUMAK_UPSERT_PORT ?? 3307),
    user: "root",
    password: "sumak",
    allowPublicKeyRetrieval: true,
    connectionLimit: 1,
  })
  const database = `sumak_${prefix}`
  await pool.query(`CREATE DATABASE IF NOT EXISTS ${database}`)
  await pool.query(`USE ${database}`)
  const [info] = await pool.query("SELECT VERSION() AS v")
  const version = /^(\d+\.\d+)/.exec(info[0].v)![1]!
  const dialect = mysqlDialect(
    /mariadb/i.test(info[0].v) ? { flavor: "mariadb", version } : { version },
  )
  for (const statement of [...drop, ...create]) await pool.query(statement)
  return {
    db: sumak({ dialect, schema, driver: mysql2Driver(pool) }),
    t,
    async close() {
      await pool.query(`DROP DATABASE ${database}`)
      await pool.end()
    },
  }
}

export async function openMssql(prefix: string): Promise<Engine> {
  const { t, schema, create, drop } = tablesOf(prefix)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mssql = (await import("mssql" as string)) as any
  const pool = new mssql.ConnectionPool({
    server: "127.0.0.1",
    port: 1434,
    user: "SA",
    password: "SumakTest1!",
    database: "master",
    options: { trustServerCertificate: true, encrypt: false },
  })
  await pool.connect()
  for (const statement of [...drop, ...create]) await pool.request().query(statement)
  return {
    db: sumak({
      dialect: mssqlDialect(),
      schema,
      driver: mssqlDriver(pool, { types: mssql.default ?? mssql }),
    }),
    t,
    async close() {
      for (const statement of drop) await pool.request().query(statement)
      await pool.close()
    },
  }
}
