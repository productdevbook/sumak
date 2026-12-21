import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import type { Dialect } from "../../../src/dialect/types.ts"
import type { Driver } from "../../../src/driver/types.ts"
import { mssqlDriver } from "../../../src/drivers/mssql.ts"
import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { MigrationWouldFailError } from "../../../src/migrate/data-checks.ts"
import { applyMigration } from "../../../src/migrate/runner.ts"
import type { MigrationOptions } from "../../../src/migrate/runner.ts"
import { sql } from "../../../src/query/sql.ts"
import { integer, varchar } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { defineTable } from "../../../src/schema/table.ts"
import { sumak } from "../../../src/sumak.ts"
import {
  liveMariadbDialect,
  liveMssqlDialect,
  liveMysqlDialect,
  livePorts,
} from "../../helpers/live-server.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
/** `LIVE_DATA_CHECKS=mysql,mssql`: the engines to run on. */
const engines = (env?.LIVE_DATA_CHECKS ?? "").split(",").filter((e) => e !== "") as Engine[]
const DATABASE = "sumak_data_checks"

type Engine = "mysql" | "mariadb" | "mssql"
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tables = Record<string, any>

interface Connection {
  readonly driver: Driver
  close(): Promise<void>
}

const dialects: Record<Engine, () => Dialect> = {
  mysql: liveMysqlDialect,
  mariadb: liveMariadbDialect,
  mssql: liveMssqlDialect,
}

const connectMysql = async (port: number): Promise<Connection> => {
  const mysql2 = (await import("mysql2/promise" as string)) as {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    createPool: (cfg: unknown) => any
  }
  const base = {
    host: "127.0.0.1",
    port,
    user: "root",
    password: "sumak",
    allowPublicKeyRetrieval: true,
    connectionLimit: 2,
  }
  const admin = mysql2.createPool(base)
  await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`)
  await admin.query(`CREATE DATABASE ${DATABASE}`)
  await admin.end()
  const pool = mysql2.createPool({ ...base, database: DATABASE })
  return { driver: mysql2Driver(pool), close: () => pool.end() }
}

const connectMssql = async (port: number): Promise<Connection> => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mssql = (await import("mssql" as string)) as any
  const Pool = (mssql.default ?? mssql).ConnectionPool
  const base = {
    server: "127.0.0.1",
    port,
    user: "SA",
    password: "SumakTest1!",
    options: { trustServerCertificate: true, encrypt: false },
  }
  const admin = new Pool({ ...base, database: "master" })
  await admin.connect()
  await admin.request().query(`DROP DATABASE IF EXISTS ${DATABASE}; CREATE DATABASE ${DATABASE}`)
  await admin.close()
  const pool = new Pool({ ...base, database: DATABASE })
  await pool.connect()
  return { driver: mssqlDriver(pool), close: () => pool.close() }
}

describe.skipIf(engines.length > 0)("data checks on live servers", () => {
  it.skip("needs LIVE_DATA_CHECKS", () => {})
})

const id = integer().primaryKey()
const before = { dc_t: { id, a: varchar(50), b: varchar(50) } }

describe.each(engines)("rows that do not allow the plan on %s", (engine) => {
  let connection: Connection

  beforeAll(async () => {
    const connect = engine === "mssql" ? connectMssql : connectMysql
    connection = await connect(livePorts[engine])
  })

  afterAll(async () => {
    await connection?.close()
  })

  beforeEach(async () => {
    const { driver } = connection
    await driver.execute("DROP TABLE IF EXISTS dc_t", [])
    await driver.execute(
      "CREATE TABLE dc_t (id int NOT NULL PRIMARY KEY, a varchar(50) NULL, b varchar(50) NULL)",
      [],
    )
    await driver.execute(
      "INSERT INTO dc_t VALUES (1, NULL, 'same'), (2, NULL, 'same'), (3, 'v', 'other')",
      [],
    )
  })

  const push = (after: Tables, opts: MigrationOptions = {}) => {
    const db = sumak({
      dialect: dialects[engine](),
      driver: connection.driver,
      schema: defineSchema({ tables: {} }),
    })
    return applyMigration(db, before, after, opts)
  }
  const refused = async (after: Tables) => {
    const error = await push(after).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MigrationWouldFailError)
    return error as MigrationWouldFailError
  }
  const columnNames = async () =>
    (
      await connection.driver.query(
        "SELECT COLUMN_NAME AS name FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'dc_t' ORDER BY ORDINAL_POSITION",
        [],
      )
    ).map((r) => r.name)

  it("a NULL under NOT NULL stops the run before the first statement", async () => {
    const error = await refused({
      dc_t: { ...before.dc_t, a: varchar(50).notNull(), extra: varchar(10) },
    })
    expect(error).toMatchObject({ reason: "null", table: "dc_t", columns: ["a"], count: 2 })
    expect(await columnNames()).toEqual(["id", "a", "b"])
  })

  it("duplicates under a unique constraint and a unique index do too", async () => {
    const unique = { dc_t: { ...before.dc_t, b: varchar(50).unique(), extra: varchar(10) } }
    expect(await refused(unique)).toMatchObject({ reason: "duplicate", columns: ["b"], count: 1 })
    expect(await columnNames()).toEqual(["id", "a", "b"])
    const indexed = {
      dc_t: defineTable("dc_t", before.dc_t, {
        indexes: [{ name: "dc_ix", columns: ["b"], unique: true }],
      }),
    }
    expect((await refused(indexed)).count).toBe(1)
  })

  it("counts NULLs as equal only where the database does", async () => {
    const unique = { dc_t: { ...before.dc_t, a: varchar(50).unique() } }
    if (engine === "mssql") expect((await refused(unique)).count).toBe(1)
    else expect((await push(unique)).applied).toBe(1)
  })

  it.runIf(engine !== "mssql")("compares only the prefix a MySQL index has", async () => {
    await connection.driver.execute("UPDATE dc_t SET b = CONCAT('same', id)", [])
    const indexed = (prefix: number) => ({
      dc_t: defineTable("dc_t", before.dc_t, {
        indexes: [{ name: "dc_ix", columns: [{ column: "b", prefix }], unique: true }],
      }),
    })
    expect((await refused(indexed(4))).count).toBe(1)
    expect((await push(indexed(10))).applied).toBe(1)
  })

  it("lets rows that fit through", async () => {
    await connection.driver.execute("UPDATE dc_t SET a = 'x', b = 'y' WHERE id = 1", [])
    await connection.driver.execute("UPDATE dc_t SET a = 'z' WHERE id = 2", [])
    const { applied } = await push(
      {
        dc_t: {
          id,
          a: varchar(50).notNull(),
          b: varchar(50).unique(),
          extra: varchar(10).notNull(),
        },
      },
      { backfill: { "dc_t.extra": sql`'f'` } },
    )
    expect(applied).toBeGreaterThan(2)
  })
})
