import { mssqlDriver } from "../../../src/drivers/mssql.ts"
import { describeLiveCli } from "./live-cli.ts"
import type { Connection } from "./live-cli.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"
const DATABASE = "sumak_live_cli"

const open = async (): Promise<Connection> => {
  const mssql = (await import("mssql" as string)) as {
    ConnectionPool: new (cfg: unknown) => any
  }
  const config = {
    server: "127.0.0.1",
    port: Number(env?.LIVE_MSSQL_PORT ?? 1434),
    user: "SA",
    password: "SumakTest1!",
    options: { trustServerCertificate: true, encrypt: false },
  }
  const admin = new mssql.ConnectionPool({ ...config, database: "master" })
  await admin.connect()
  await admin.request().query(`IF DB_ID('${DATABASE}') IS NULL CREATE DATABASE ${DATABASE}`)
  await admin.close()
  const pool = new mssql.ConnectionPool({ ...config, database: DATABASE, pool: { max: 1 } })
  await pool.connect()
  const names = async (sql: string): Promise<string[]> =>
    (await pool.request().query(sql)).recordset.map((r: { name: string }) => r.name)
  return {
    driver: mssqlDriver(pool),
    async exec(sql) {
      await pool.request().query(sql)
    },
    tables: () => names("SELECT name FROM sys.tables WHERE is_ms_shipped = 0"),
    views: () => names("SELECT name FROM sys.views WHERE is_ms_shipped = 0"),
    async close() {
      await pool.close()
    },
  }
}

describeLiveCli({
  dialect: "mssql",
  enabled,
  connect: open,
  comparesViews: true,
  async reset(conn) {
    for (const v of await conn.views()) await conn.exec(`DROP VIEW IF EXISTS [${v}]`)
    await conn.exec(`
      DECLARE @sql nvarchar(max) = N'';
      SELECT @sql += N'ALTER TABLE [' + OBJECT_NAME(parent_object_id) + N'] DROP CONSTRAINT [' + name + N'];'
        FROM sys.foreign_keys;
      SELECT @sql += N'DROP TABLE [' + name + N'];' FROM sys.tables WHERE is_ms_shipped = 0;
      EXEC sp_executesql @sql;
    `)
  },
  async scratchLeft(conn) {
    return (await conn.tables()).some((t) => t.startsWith("__sumak_t_"))
  },
})
