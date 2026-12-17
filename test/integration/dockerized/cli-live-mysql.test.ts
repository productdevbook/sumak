import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { describeLiveCli } from "./live-cli.ts"
import type { Connection } from "./live-cli.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"
const DATABASE = "sumak_live_cli"

const open = async (): Promise<Connection> => {
  const mysql2 = (await import("mysql2/promise" as string)) as {
    createPool: (cfg: unknown) => any
  }
  const config = {
    host: "127.0.0.1",
    port: Number(env?.LIVE_MYSQL_PORT ?? 3307),
    user: "root",
    password: "sumak",
    allowPublicKeyRetrieval: true,
    connectionLimit: 1,
  }
  const admin = mysql2.createPool({ ...config, connectionLimit: 1 })
  await admin.query(`CREATE DATABASE IF NOT EXISTS ${DATABASE}`)
  await admin.end()
  const pool = mysql2.createPool({ ...config, database: DATABASE })
  return {
    driver: mysql2Driver(pool),
    async exec(sql) {
      await pool.query(sql)
    },
    async tables() {
      const [rows] = await pool.query(
        "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ? AND table_type = 'BASE TABLE'",
        [DATABASE],
      )
      return rows.map((r: { name: string }) => r.name)
    },
    async views() {
      const [rows] = await pool.query(
        "SELECT table_name AS name FROM information_schema.views WHERE table_schema = ?",
        [DATABASE],
      )
      return rows.map((r: { name: string }) => r.name)
    },
    async close() {
      await pool.end()
    },
  }
}

describeLiveCli({
  dialect: "mysql",
  enabled,
  connect: open,
  comparesViews: false,
  async reset(conn) {
    for (const v of await conn.views()) await conn.exec(`DROP VIEW IF EXISTS \`${v}\``)
    const tables = await conn.tables()
    if (tables.length === 0) return
    await conn.exec("SET FOREIGN_KEY_CHECKS = 0")
    await conn.exec(`DROP TABLE IF EXISTS ${tables.map((t) => `\`${t}\``).join(", ")}`)
    await conn.exec("SET FOREIGN_KEY_CHECKS = 1")
  },
  async scratchLeft(conn) {
    try {
      await conn.exec("SHOW CREATE TABLE `__sumak_t_lcs_users`")
      return true
    } catch {
      return false
    }
  },
})
