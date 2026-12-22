import { afterAll, beforeAll } from "vitest"

import type { Driver } from "../../../src/driver/types.ts"
import { pgDriver } from "../../../src/drivers/pg.ts"
import { livePgDialect, livePorts } from "../../helpers/live-server.ts"

/** A database of its own on the live PostgreSQL, made before the tests of a file, on one connection. */
export function livePgDatabase(name: string, extension?: string) {
  let pool: any
  let driver: Driver
  beforeAll(async () => {
    const pg = (await import("pg" as string)) as { Pool: new (cfg: unknown) => any }
    const connect = (database: string) =>
      new pg.Pool({
        host: "127.0.0.1",
        port: livePorts.pg,
        user: "postgres",
        password: "sumak",
        database,
        max: 1,
      })
    const admin = connect("postgres")
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
    await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`)
    await admin.end()
    pool = connect(name)
    if (extension !== undefined) await pool.query(`CREATE EXTENSION ${extension}`)
    driver = pgDriver(pool)
  })
  afterAll(async () => {
    await pool?.end()
  })
  return () => ({ dialect: livePgDialect(), driver })
}
