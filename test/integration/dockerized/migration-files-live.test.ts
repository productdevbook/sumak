import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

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
import { readLiveSchema } from "../../../src/migrate/live.ts"
import { createMigrator } from "../../../src/migrate/migrator.ts"
import { MigrationStepError, planMigration } from "../../../src/migrate/runner.ts"
import { serializeSchema, stableJson } from "../../../src/migrate/snapshot.ts"
import type { SchemaSnapshot } from "../../../src/migrate/snapshot.ts"
import { integer, varchar } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
/** `LIVE_MIGRATION_FILES=mysql:3307,mssql:1434,pg:5433`: the engines to run on and their ports. */
const targets = (env?.LIVE_MIGRATION_FILES ?? "").split(",").filter((t) => t !== "")
const DATABASE = "sumak_files"

interface Pool {
  readonly driver: Driver
  close(): Promise<void>
}

interface Engine {
  readonly dialect: () => Dialect
  readonly connect: (port: number, database?: string) => Promise<Pool>
  readonly createDatabase: (admin: Driver) => Promise<unknown>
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
  createDatabase: (admin) => admin.execute(`CREATE DATABASE IF NOT EXISTS ${DATABASE}`, []),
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

const engines: Record<string, Engine> = {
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
    createDatabase: (admin) =>
      admin.execute(`IF DB_ID('${DATABASE}') IS NULL CREATE DATABASE ${DATABASE}`, []),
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
    async createDatabase(admin) {
      const found = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [DATABASE])
      if (found.length === 0) await admin.execute(`CREATE DATABASE ${DATABASE}`, [])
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

describe.skipIf(targets.length > 0)("migration files on live servers", () => {
  it.skip("needs LIVE_MIGRATION_FILES", () => {})
})

const [A, B, C] = ["20261218143000", "20261218143001", "20261218143002"]
const file = (id: string, ...sql: string[]) => ({
  name: `${id}_f.sql`,
  sql: sql.map((s) => `-- sumak:statement\n${s};\n`).join(""),
})
const a = file(A, "CREATE TABLE mf_a (id int NOT NULL)")
const b = file(B, "CREATE TABLE mf_b (id int NOT NULL)")

for (const target of targets) {
  const [name, port] = target.split(":") as [string, string]
  const engine = engines[name]!
  const transactional = engine.dialect().transactionalDdl

  describe(`migration files on ${name}`, () => {
    const pools: Pool[] = []
    const open = async (): Promise<Driver> => {
      const pool = await engine.connect(Number(port), DATABASE)
      pools.push(pool)
      return pool.driver
    }
    let driver: Driver
    const instance = (on: Driver = driver) =>
      sumak({ dialect: engine.dialect(), driver: on, schema: defineSchema({ tables: {} }) })
    const migrator = (files: { name: string; sql: string }[], on?: Driver) =>
      createMigrator(instance(on), { files })
    const rows = async () =>
      (
        await driver.query(
          "SELECT id, statements_applied AS done, CASE WHEN applied_at IS NULL THEN 0 ELSE 1 END AS complete FROM sumak_migrations ORDER BY id",
          [],
        )
      ).map((r) => ({ id: r.id, done: Number(r.done), complete: Number(r.complete) }))
    const tables = async () => (await engine.introspect(driver)).tables.map((t) => t.name).sort()
    const dropAll = async (): Promise<void> => {
      for (const table of ["mf_a", "mf_b", "mf_c", "mf_p", "sumak_migrations"]) {
        await driver.execute(`DROP TABLE IF EXISTS ${table}`, [])
      }
    }

    beforeAll(async () => {
      const admin = await engine.connect(Number(port))
      await engine.createDatabase(admin.driver)
      await admin.close()
      driver = await open()
    })

    beforeEach(dropAll)

    afterAll(async () => {
      if (driver !== undefined) await dropAll()
      for (const pool of pools) await pool.close()
    })

    it("creates the history table and applies each file once", async () => {
      expect(await migrator([b, a]).up()).toEqual([
        { id: A, status: "applied" },
        { id: B, status: "applied" },
      ])
      expect(await migrator([a, b]).up()).toEqual([])
      expect((await driver.query(engine.columns, [])).map((r) => r.c)).toEqual(engine.types)
      expect(await rows()).toEqual([
        { id: A, done: 1, complete: 1 },
        { id: B, done: 1, complete: 1 },
      ])
      expect((await migrator([a, b]).status()).map((s) => s.status)).toEqual(["applied", "applied"])
    })

    it("applies each file once when two runs meet", async () => {
      const [one, two] = [await open(), await open()]
      const results = await Promise.all([migrator([a, b], one).up(), migrator([a, b], two).up()])
      expect(
        results
          .flat()
          .map((s) => s.id)
          .sort(),
      ).toEqual([A, B])
      expect(await rows()).toHaveLength(2)
    })

    it("keeps what a failed file committed, and only that", async () => {
      const create = "CREATE TABLE mf_c (id int NOT NULL)"
      const last = "INSERT INTO mf_c (id) VALUES (7)"
      const bad = file(C, create, "SELEC 1", last)
      const error = await migrator([a, bad])
        .up()
        .catch((e: unknown) => e)
      expect(error).toBeInstanceOf(MigrationStepError)
      expect(error).toMatchObject({
        file: bad.name,
        index: 1,
        transactional,
        applied: transactional ? [] : [create],
      })
      const [state] = (await migrator([a, bad]).status()).slice(-1)
      expect(state!.status).toBe(transactional ? "pending" : "failed")
      expect(await tables()).toEqual(transactional ? ["mf_a"] : ["mf_a", "mf_c"])
      if (!transactional) {
        expect((await rows())[1]).toEqual({ id: C, done: 1, complete: 0 })
      }

      const fixed = file(C, create, "INSERT INTO mf_c (id) VALUES (6)", last)
      expect(await migrator([a, fixed]).up()).toEqual([{ id: C, status: "applied" }])
      const found = await driver.query("SELECT id FROM mf_c ORDER BY id", [])
      expect(found.map((r) => r.id)).toEqual([6, 7])
      expect((await rows())[1]).toEqual({ id: C, done: 3, complete: 1 })
    })

    it.runIf(name === "mssql")("runs a MERGE, which needs its semicolon", async () => {
      const merge = file(
        B,
        "MERGE INTO mf_a AS t USING (VALUES (1)) AS s (id) ON t.id = s.id WHEN NOT MATCHED THEN INSERT (id) VALUES (s.id)",
      )
      await migrator([a, merge]).up()
      expect(await driver.query("SELECT id FROM mf_a", [])).toEqual([{ id: 1 }])
    })

    it("is in no removal list or introspection", async () => {
      await migrator([a]).up()
      const live = await readLiveSchema(instance(), defineSchema({ tables: {} }))
      expect(live.removals).toEqual(["table mf_a"])
      expect(await tables()).toEqual(["mf_a"])
    })

    it("applies the plan from a snapshot, after which the database is the schema", async () => {
      const make = (length: number) =>
        defineSchema({
          tables: {
            mf_p: {
              id: integer().primaryKey(),
              slug: varchar(length).notNull().defaultTo("x"),
              n: integer().check("n > 0"),
            },
          },
        })
      const dialect = engine.dialect()
      const stored = (schema: ReturnType<typeof make>): SchemaSnapshot =>
        JSON.parse(stableJson(serializeSchema(schema, dialect)))
      const sqlOf = (before: SchemaSnapshot | object, after: ReturnType<typeof make>) =>
        planMigration(instance(), before, after).steps.map((s) => s.sql)

      const first = file(A, ...sqlOf({}, make(20)))
      const second = file(B, ...sqlOf(stored(make(20)), make(40)))
      await migrator([first, second]).up()
      expect(sqlOf(stored(make(40)), make(40))).toEqual([])
      const live = await readLiveSchema(instance(), make(40))
      expect(planMigration(instance(), live.before, make(40)).steps).toEqual([])
    })
  })
}
