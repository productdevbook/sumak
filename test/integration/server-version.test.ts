import { describe, expect, it } from "vitest"

import { livePorts, liveVersions } from "../helpers/live-server.ts"

const MSSQL_YEARS: Readonly<Record<number, string>> = { 15: "2019", 16: "2022", 17: "2025" }

const startsWithVersion = (found: string, wanted: string) =>
  expect(`${found}.`.startsWith(`${wanted}.`), `${found} is not ${wanted}`).toBe(true)

async function mysqlVersion(port: number): Promise<string> {
  const mysql2 = (await import("mysql2/promise" as string)) as {
    createConnection: (config: unknown) => Promise<any>
  }
  const connection = await mysql2.createConnection({
    host: "127.0.0.1",
    port,
    user: "root",
    password: "sumak",
    allowPublicKeyRetrieval: true,
  })
  const [rows] = await connection.query("SELECT VERSION() AS v")
  await connection.end()
  return rows[0].v
}

describe("the server is the version its CI cell names", () => {
  it.runIf(liveVersions.pg)("PostgreSQL", async () => {
    const pg = (await import("pg" as string)) as { Client: new (config: unknown) => any }
    const client = new pg.Client({
      host: "127.0.0.1",
      port: livePorts.pg,
      user: "postgres",
      password: "sumak",
      database: "postgres",
    })
    await client.connect()
    const { rows } = await client.query("SHOW server_version_num")
    await client.end()
    expect(String(Math.floor(Number(rows[0].server_version_num) / 10000))).toBe(liveVersions.pg)
  })

  it.runIf(liveVersions.mysql)("MySQL", async () => {
    const found = await mysqlVersion(livePorts.mysql)
    expect(found).not.toMatch(/mariadb/i)
    startsWithVersion(found, liveVersions.mysql!)
  })

  it.runIf(liveVersions.mariadb)("MariaDB", async () => {
    const found = await mysqlVersion(livePorts.mariadb)
    expect(found).toMatch(/mariadb/i)
    startsWithVersion(found.split("-")[0]!, liveVersions.mariadb!)
  })

  it.runIf(liveVersions.mssql)("SQL Server", async () => {
    const mssql = (await import("mssql" as string)) as {
      ConnectionPool: new (config: unknown) => any
    }
    const pool = new mssql.ConnectionPool({
      server: "127.0.0.1",
      port: livePorts.mssql,
      user: "SA",
      password: "SumakTest1!",
      database: "master",
      options: { trustServerCertificate: true, encrypt: false },
    })
    await pool.connect()
    const { recordset } = await pool
      .request()
      .query("SELECT CAST(SERVERPROPERTY('ProductMajorVersion') AS int) AS v")
    await pool.close()
    expect(MSSQL_YEARS[recordset[0].v]).toBe(liveVersions.mssql)
  })

  it.runIf(liveVersions.sqlite)("SQLite", async () => {
    const Database = (await import("better-sqlite3" as any)).default as new (file: string) => any
    const database = new Database(":memory:")
    const found = database.prepare("SELECT sqlite_version() AS v").get().v
    database.close()
    expect(found).toBe(liveVersions.sqlite)
  })
})
