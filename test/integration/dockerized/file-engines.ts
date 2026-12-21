import { mssqlDialect } from "../../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import { pgDialect } from "../../../src/dialect/pg.ts"
import type { Dialect } from "../../../src/dialect/types.ts"
import type { Driver } from "../../../src/driver/types.ts"
import { mssqlDriver } from "../../../src/drivers/mssql.ts"
import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { pgDriver } from "../../../src/drivers/pg.ts"
import { introspectMssql } from "../../../src/introspect/mssql.ts"
import { introspectMysql } from "../../../src/introspect/mysql.ts"
import { introspectPg } from "../../../src/introspect/pg.ts"
import type { IntrospectedSchema } from "../../../src/introspect/types.ts"

export interface Pool {
  readonly driver: Driver
  close(): Promise<void>
}

export interface Engine {
  readonly dialect: () => Dialect
  readonly connect: (port: number, database?: string) => Promise<Pool>
  readonly createDatabase: (admin: Driver, name: string) => Promise<unknown>
  readonly introspect: (driver: Driver) => Promise<IntrospectedSchema>
  readonly columns: string
  /** The types of the history table, in order. */
  readonly types: readonly string[]
}

const mysql: Engine = {
  dialect: () => mysqlDialect(),
  async connect(port, database) {
    const mysql2 = (await import("mysql2/promise" as string)) as {
      createPool: (cfg: unknown) => any
    }
    const pool = mysql2.createPool({
      host: "127.0.0.1",
      port,
      user: "root",
      password: "sumak",
      allowPublicKeyRetrieval: true,
      connectionLimit: 3,
      ...(database === undefined ? {} : { database }),
    })
    return { driver: mysql2Driver(pool), close: () => pool.end() }
  },
  createDatabase: (admin, name) => admin.execute(`CREATE DATABASE IF NOT EXISTS ${name}`, []),
  introspect: (driver) => introspectMysql(driver),
  columns:
    "SELECT CONCAT(column_name, ' ', data_type, ' ', is_nullable) AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'sumak_migrations' ORDER BY ordinal_position",
  types: [
    "id varchar NO",
    "name varchar NO",
    "checksum varchar NO",
    "statements_applied int NO",
    "applied_at datetime YES",
    "duration_ms int YES",
  ],
}

/** The servers the migration file tests run on, by the name their environment variable uses. */
export const engines: Record<string, Engine> = {
  mysql,
  mariadb: { ...mysql, dialect: () => mysqlDialect({ flavor: "mariadb" }) },
  mssql: {
    dialect: () => mssqlDialect(),
    async connect(port, database) {
      const mssql = (await import("mssql" as string)) as {
        ConnectionPool: new (cfg: unknown) => any
      }
      const pool = new mssql.ConnectionPool({
        server: "127.0.0.1",
        port,
        user: "SA",
        password: "SumakTest1!",
        database: database ?? "master",
        options: { trustServerCertificate: true, encrypt: false },
        pool: { max: 3 },
      })
      await pool.connect()
      return { driver: mssqlDriver(pool), close: () => pool.close() }
    },
    createDatabase: (admin, name) =>
      admin.execute(`IF DB_ID('${name}') IS NULL CREATE DATABASE ${name}`, []),
    introspect: (driver) => introspectMssql(driver),
    columns:
      "SELECT COLUMN_NAME + ' ' + DATA_TYPE + ' ' + IS_NULLABLE AS c FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'sumak_migrations' ORDER BY ORDINAL_POSITION",
    types: [
      "id varchar NO",
      "name nvarchar NO",
      "checksum varchar NO",
      "statements_applied int NO",
      "applied_at datetime2 YES",
      "duration_ms int YES",
    ],
  },
  pg: {
    dialect: () => pgDialect(),
    async connect(port, database = "postgres") {
      const { default: pg } = (await import("pg" as string)) as {
        default: { Pool: new (cfg: unknown) => any }
      }
      const pool = new pg.Pool({
        host: "127.0.0.1",
        port,
        user: "postgres",
        password: "sumak",
        database,
        max: 3,
      })
      return { driver: pgDriver(pool), close: () => pool.end() }
    },
    async createDatabase(admin, name) {
      const found = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])
      if (found.length === 0) await admin.execute(`CREATE DATABASE ${name}`, [])
    },
    introspect: (driver) => introspectPg(driver),
    columns:
      "SELECT column_name || ' ' || udt_name || ' ' || is_nullable AS c FROM information_schema.columns WHERE table_name = 'sumak_migrations' ORDER BY ordinal_position",
    types: [
      "id varchar NO",
      "name varchar NO",
      "checksum varchar NO",
      "statements_applied int4 NO",
      "applied_at timestamptz YES",
      "duration_ms int4 YES",
    ],
  },
}
