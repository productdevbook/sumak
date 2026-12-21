import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { mssqlDialect } from "../../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import { mssqlDriver } from "../../../src/drivers/mssql.ts"
import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { applyMigration } from "../../../src/migrate/runner.ts"
import {
  bigserial,
  boolean,
  date,
  doublePrecision,
  integer,
  numeric,
  real,
  time,
  timestamp,
  timestamptz,
  uuid,
  varchar,
} from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const integration = env?.INTEGRATION_DB === "1"
const mysqlPort = Number(env?.LIVE_PAGE_MYSQL_PORT ?? 0)
const mssqlPort = Number(env?.LIVE_PAGE_MSSQL_PORT ?? 0)
const flavor = env?.LIVE_PAGE_FLAVOR === "mariadb" ? "mariadb" : "mysql"

const DATABASE = "sumak_page"

const schema = defineSchema({
  tables: {
    events: {
      id: bigserial().primaryKey(),
      at: timestamp().notNull(),
      zoned: timestamptz().notNull(),
      day: date().notNull(),
      hour: time().notNull(),
      amount: numeric(30, 10).notNull(),
      ratio: doublePrecision().notNull(),
      small: real().notNull(),
      ok: boolean().notNull(),
      name: varchar(20).notNull(),
      token: uuid().notNull(),
      n: integer().notNull(),
    },
  },
})

const KEYS = [
  "at",
  "zoned",
  "day",
  "hour",
  "amount",
  "ratio",
  "small",
  "ok",
  "name",
  "token",
  "n",
] as const

type AnyDb = any

/** Neighbours differ only in digits a Date or a number does not hold. */
const insert = (i: number, fraction: (n: number) => string, zone: string) => {
  const pair = Math.floor(i / 2)
  return `INSERT INTO events (at, zoned, day, hour, amount, ratio, small, ok, name, token, n) VALUES (
    '2024-01-01T00:00:00.${fraction(pair)}', '2024-01-01T00:00:00.${fraction(pair)}${zone}',
    '2024-01-0${1 + Math.floor(i / 3)}', '10:00:0${pair}',
    12345678901234567890.000000000${pair}, ${0.1 + pair * 1e-16}, ${0.1 * pair}, ${i % 2},
    'n${i % 3}', '00000000-0000-4000-8000-00000000000${i % 4}', ${pair})`
}

function pages(open: () => AnyDb) {
  it("walks every type of key in the order the server has, both ways", async () => {
    const db = open()
    for (const column of KEYS) {
      for (const direction of ["asc", "desc"] as const) {
        const base = db.selectFrom("events").select("id")
        const all = await base
          .orderBy(({ events }: any) => [events[column][direction](), events.id])
          .many()
        const q = base.cursor(({ events }: any) => [events[column][direction](), events.id], {
          limit: 2,
        })
        const ahead: bigint[] = []
        const back: bigint[] = []
        let page = await q.page({ secret: "s" })
        for (;;) {
          ahead.push(...page.rows.map((r: any) => r.id))
          if (!page.hasNext || ahead.length > 20) break
          page = await q.page({ after: page.endCursor, secret: "s" })
        }
        for (;;) {
          back.unshift(...page.rows.map((r: any) => r.id))
          if (!page.hasPrev || back.length > 20) break
          page = await q.page({ before: page.startCursor, secret: "s" })
        }
        const expected = all.map((r: any) => r.id)
        expect(expected).toHaveLength(7)
        expect(ahead, `${column} ${direction}`).toEqual(expected)
        expect(back, `${column} ${direction} back`).toEqual(expected)
      }
    }
  })

  it("the total of paginate() is the row count, plain and as a subquery", async () => {
    const db = open()
    const base = db.selectFrom("events").select("name").orderBy("name")
    const shapes = [
      base,
      base.distinct(),
      base.groupBy("name"),
      db
        .selectFrom("events")
        .select("name")
        .unionAll(db.selectFrom("events").select("name"))
        .orderBy("name"),
      db
        .with("t", db.selectFrom("events").select("n").distinct())
        .selectFrom("t")
        .select("n")
        .distinct()
        .orderBy("n"),
    ]
    for (const [i, q] of shapes.entries()) {
      const all = await q.many()
      const { rows, total } = await q.paginate({ page: 2, pageSize: 2 })
      expect(total, `shape ${i}`).toBe(all.length)
      expect(rows, `shape ${i}`).toEqual(all.slice(2, 4))
    }
  })
}

describe.runIf(integration && mysqlPort > 0)(`pages on ${flavor}`, () => {
  let pool: any
  let db: AnyDb

  beforeAll(async () => {
    const mysql2 = (await import("mysql2/promise" as string)) as {
      createPool: (cfg: unknown) => any
    }
    const config = {
      host: "127.0.0.1",
      port: mysqlPort,
      user: "root",
      password: "sumak",
      allowPublicKeyRetrieval: true,
    }
    const admin = mysql2.createPool(config)
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`)
    await admin.query(`CREATE DATABASE ${DATABASE}`)
    await admin.end()
    pool = mysql2.createPool({ ...config, database: DATABASE })
    db = sumak({
      dialect: mysqlDialect(flavor === "mariadb" ? { flavor: "mariadb", version: "10.11" } : {}),
      driver: mysql2Driver(pool),
      schema,
    })
    await applyMigration(db, {}, schema)
    for (let i = 1; i <= 7; i++) await pool.query(insert(i, (n) => `12345${n}`, ""))
  })

  afterAll(async () => {
    await pool?.query(`DROP DATABASE IF EXISTS ${DATABASE}`)
    await pool?.end()
  })

  pages(() => db)
})

describe.runIf(integration && mssqlPort > 0)("pages on SQL Server", () => {
  let pool: any
  let db: AnyDb

  beforeAll(async () => {
    const { default: sql } = (await import("mssql" as string)) as { default: any }
    const config = {
      server: "127.0.0.1",
      port: mssqlPort,
      user: "SA",
      password: "SumakTest1!",
      options: { encrypt: false, trustServerCertificate: true },
    }
    const admin = await new sql.ConnectionPool({ ...config, database: "master" }).connect()
    await admin.request().batch(`IF DB_ID('${DATABASE}') IS NOT NULL DROP DATABASE ${DATABASE}`)
    await admin.request().batch(`CREATE DATABASE ${DATABASE}`)
    await admin.close()
    pool = await new sql.ConnectionPool({ ...config, database: DATABASE }).connect()
    db = sumak({ dialect: mssqlDialect(), driver: mssqlDriver(pool, { types: sql }), schema })
    await applyMigration(db, {}, schema)
    for (let i = 1; i <= 7; i++) {
      await pool.request().batch(insert(i, (n) => `123456${n}`, "+02:00"))
    }
  })

  afterAll(async () => {
    await pool?.close()
  })

  pages(() => db)
})
