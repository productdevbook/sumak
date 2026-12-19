import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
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

await Promise.all([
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
])
