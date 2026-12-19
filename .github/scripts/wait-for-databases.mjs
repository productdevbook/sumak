import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const wanted = (process.env.WAIT_FOR ?? "mysql,postgres,mssql").split(",")
const deadline = Date.now() + 180_000

async function until(name, attempt) {
  for (;;) {
    try {
      await attempt()
      console.log(`${name} is ready`)
      return
    } catch (error) {
      if (Date.now() > deadline) throw new Error(`${name} did not become ready: ${error.message}`)
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
  }
}

const checks = {
  mysql: () =>
    until("mysql", async () => {
      const mysql = require("mysql2/promise")
      const connection = await mysql.createConnection({
        host: "127.0.0.1",
        port: 3307,
        user: "root",
        password: "sumak",
        allowPublicKeyRetrieval: true,
      })
      await connection.query("SELECT 1")
      await connection.end()
    }),
  mariadb: () =>
    until("mariadb", async () => {
      const mysql = require("mysql2/promise")
      const connection = await mysql.createConnection({
        host: "127.0.0.1",
        port: Number(process.env.MARIADB_PORT ?? 3308),
        user: "root",
        password: "sumak",
      })
      await connection.query("SELECT 1")
      await connection.end()
    }),
  postgres: () =>
    until("postgres", async () => {
      const { Client } = require("pg")
      const client = new Client({
        host: "127.0.0.1",
        port: 5433,
        user: "postgres",
        password: "sumak",
        database: "postgres",
      })
      await client.connect()
      await client.query("SELECT 1")
      await client.end()
    }),
  mssql: () =>
    until("mssql", async () => {
      const mssql = require("mssql")
      const pool = new mssql.ConnectionPool({
        server: "127.0.0.1",
        port: 1434,
        user: "SA",
        password: "SumakTest1!",
        database: "master",
        options: { trustServerCertificate: true, encrypt: false },
      })
      await pool.connect()
      await pool.request().query("SELECT 1")
      await pool.close()
    }),
}

await Promise.all(wanted.map((name) => checks[name]()))
