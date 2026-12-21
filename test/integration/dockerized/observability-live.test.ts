import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { mssqlDialect } from "../../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import { pgDialect } from "../../../src/dialect/pg.ts"
import { sqliteDialect } from "../../../src/dialect/sqlite.ts"
import type { Dialect } from "../../../src/dialect/types.ts"
import type { Driver, QueryEvent } from "../../../src/driver/types.ts"
import { betterSqlite3Driver } from "../../../src/drivers/better-sqlite3.ts"
import { mssqlDriver } from "../../../src/drivers/mssql.ts"
import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { pgDriver } from "../../../src/drivers/pg.ts"
import { createOtelListener } from "../../../src/otel.ts"
import { debugLogger } from "../../../src/plugin/factories.ts"
import { integer, varchar } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"
const wanted = (env?.LIVE_OBSERVABILITY ?? "pg,mysql,mssql,sqlite").split(",")
const DATABASE = "sumak_live_observability"

const schema = defineSchema({
  tables: { obs_users: { id: integer().primaryKey(), name: varchar(50).notNull().unique() } },
})
const CREATE =
  "CREATE TABLE obs_users (id int NOT NULL PRIMARY KEY, name varchar(50) NOT NULL UNIQUE)"

interface Live {
  readonly driver: Driver
  readonly close: () => Promise<unknown>
}

interface EngineCase {
  readonly dialect: Dialect
  readonly system: string
  readonly duplicate: string
  open(): Promise<Live>
}

const mysqlLike = async (port: number): Promise<Live> => {
  const mysql2 = (await import("mysql2/promise" as string)) as { createPool: (cfg: unknown) => any }
  const config = {
    host: "127.0.0.1",
    port,
    user: "root",
    password: "sumak",
    allowPublicKeyRetrieval: true,
  }
  const admin = mysql2.createPool(config)
  await admin.query(`CREATE DATABASE IF NOT EXISTS ${DATABASE}`)
  await admin.end()
  const pool = mysql2.createPool({ ...config, database: DATABASE })
  await pool.query("DROP TABLE IF EXISTS obs_users")
  await pool.query(CREATE)
  return { driver: mysql2Driver(pool), close: () => pool.end() }
}

const engines: Record<string, EngineCase> = {
  sqlite: {
    dialect: sqliteDialect(),
    system: "sqlite",
    duplicate: "SQLITE_CONSTRAINT_UNIQUE",
    async open() {
      const { default: Database } = await import("better-sqlite3")
      const db = new Database(":memory:")
      db.exec(CREATE)
      return { driver: betterSqlite3Driver(db), close: async () => db.close() }
    },
  },
  pg: {
    dialect: pgDialect(),
    system: "postgresql",
    duplicate: "23505",
    async open() {
      const { default: pg } = (await import("pg" as string)) as {
        default: { Pool: new (cfg: unknown) => any }
      }
      const pool = new pg.Pool({
        host: "127.0.0.1",
        port: Number(env?.LIVE_PG_PORT ?? 5433),
        user: "postgres",
        password: "sumak",
        database: "postgres",
      })
      await pool.query("DROP TABLE IF EXISTS obs_users")
      await pool.query(CREATE)
      return { driver: pgDriver(pool), close: () => pool.end() }
    },
  },
  mysql: {
    dialect: mysqlDialect(),
    system: "mysql",
    duplicate: "1062",
    open: () => mysqlLike(Number(env?.LIVE_MYSQL_PORT ?? 3307)),
  },
  mariadb: {
    dialect: mysqlDialect({ flavor: "mariadb" }),
    system: "mariadb",
    duplicate: "1062",
    open: () => mysqlLike(Number(env?.LIVE_MARIADB_PORT ?? 3308)),
  },
  mssql: {
    dialect: mssqlDialect(),
    system: "microsoft.sql_server",
    duplicate: "2627",
    async open() {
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
      const master = new mssql.ConnectionPool({ ...config, database: "master" })
      await master.connect()
      await master.request().query(`IF DB_ID('${DATABASE}') IS NULL CREATE DATABASE ${DATABASE}`)
      await master.close()
      const pool = new mssql.ConnectionPool({ ...config, database: DATABASE })
      await pool.connect()
      await pool.request().query("DROP TABLE IF EXISTS obs_users")
      await pool.request().query(CREATE)
      return { driver: mssqlDriver(pool), close: () => pool.close() }
    },
  },
}

describe.each(wanted)("query events on %s", (name) => {
  const engine = engines[name]!
  let live: Live

  beforeAll(async () => {
    if (enabled) live = await engine.open()
  })
  afterAll(async () => {
    await live?.close()
  })

  it.skipIf(!enabled)("runs a labelled statement with its comment, prepared or not", async () => {
    const events: QueryEvent[] = []
    const db = sumak({
      dialect: engine.dialect,
      schema,
      driver: live.driver,
      sqlComments: true,
      onQuery: (event) => events.push(event),
    })
    const users = db.selectFrom("obs_users").select("name")
    await db.insertInto("obs_users").values({ id: 1, name: "ada" }).label("users.create").exec()
    expect(await users.label("GET /users:id a-b_c.d").many()).toEqual([{ name: "ada" }])
    for (const label of ["a", "b", "a"]) {
      expect(await users.label(label).toCompiled<{}>().many({})).toEqual([{ name: "ada" }])
    }
    const comments = events
      .filter((event) => event.phase === "end")
      .map((event) => /^\/\* label=(.*?) \*\/ /.exec(event.sql)?.[1])
    expect(comments).toEqual(["users.create", "GET /users:id a-b_c.d", "a", "b", "a"])
  })

  it.skipIf(!enabled)("prints no value of a duplicate key", async () => {
    const secret = `dup-secret-${name}`
    const lines: unknown[] = []
    const spies = (["log", "error"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation((...args) => void lines.push(args)),
    )
    const exporter = new InMemorySpanExporter()
    const tracer = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    }).getTracer("live")
    const events: QueryEvent[] = []
    try {
      const db = sumak({
        dialect: engine.dialect,
        schema,
        driver: live.driver,
        log: true,
        plugins: [
          debugLogger({ color: false }),
          {
            name: "events",
            setup: (api) => {
              api.addOnQuery((event) => events.push(event))
              api.addOnQuery(createOtelListener({ tracer, includeSql: true, params: "redact" }))
            },
          },
        ],
      })
      await db.insertInto("obs_users").values({ id: 10, name: secret }).exec()
      await expect(
        db.insertInto("obs_users").values({ id: 11, name: secret }).exec(),
      ).rejects.toThrow()
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
    const failed = exporter.getFinishedSpans()[1]!
    expect(failed.attributes).toMatchObject({
      "db.system.name": engine.system,
      "error.type": engine.duplicate,
      "db.response.status_code": engine.duplicate,
    })
    const spans = exporter
      .getFinishedSpans()
      .map((span) => [span.name, span.attributes, span.status, span.events])
    expect(lines.length).toBeGreaterThan(4)
    expect(JSON.stringify([lines, spans])).not.toContain(secret)

    const error = events.at(-1)!
    expect(error.phase).toBe("error")
    expect(error.params).toContain(secret)
  })
})
