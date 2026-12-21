import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { val } from "../../../src/query/expression.ts"
import { coalesce } from "../../../src/query/functions.ts"
import { sql } from "../../../src/query/sql.ts"
import { bigint, boolean, bytea, integer, timestamp, varchar } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"
import {
  liveMariadbDialect,
  liveMssqlDialect,
  liveMysqlDialect,
  livePorts,
} from "../../helpers/live-server.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"
const flavor = env?.WAIT_FOR === "mariadb" ? "mariadb" : "mysql"
const withMssql = enabled && flavor === "mysql"

const schema = defineSchema({
  tables: {
    dbg_items: {
      id: integer().primaryKey(),
      name: varchar(50).notNull(),
      active: boolean(),
      at: timestamp(),
      payload: bytea(),
      big: bigint(),
    },
  },
})

const at = new Date("2026-03-04T05:06:07.089Z")
const row = {
  name: "O'Br\\ien ? $1 @p0 ğ",
  active: true,
  at,
  payload: new Uint8Array([0, 10, 255]),
  big: 9007199254740993n,
}

type Run = (sql: string, params?: readonly unknown[]) => Promise<Record<string, unknown>[]>

const mysqlDb = sumak({
  dialect: flavor === "mariadb" ? liveMariadbDialect() : liveMysqlDialect(),
  schema,
})
const mssqlDb = sumak({ dialect: liveMssqlDialect(), schema })
type AnyDb = typeof mysqlDb

async function writesTheSameRow(db: AnyDb, run: Run): Promise<void> {
  const bound = db
    .insertInto("dbg_items")
    .values({ id: 1, ...row })
    .toSQL()
  await run(bound.sql, bound.params)
  await run(
    db
      .insertInto("dbg_items")
      .values({ id: 2, ...row })
      .toDebugSQL(),
  )
  const [first, second] = await run("SELECT * FROM dbg_items ORDER BY id")
  expect(first).toBeDefined()
  expect({ ...second, id: 1 }).toEqual(first)
}

async function selectsTheSameRows(db: AnyDb, run: Run): Promise<void> {
  const q = db
    .selectFrom("dbg_items")
    .select("id")
    .where(({ dbg_items: t }) => t.at.eq(at))
    .where(({ dbg_items: t }) => t.name.eq(row.name))
    .where(({ dbg_items: t }) => t.active.eq(true))
    .where(({ dbg_items: t }) => sql<boolean>`${t.payload} = ${row.payload}`)
    .where(({ dbg_items: t }) => sql<boolean>`${coalesce(t.big, 0n)} IN ${sql.list([row.big])}`)
    .orderBy("id")
  expect(await run(q.toDebugSQL())).toEqual([{ id: 1 }, { id: 2 }])
  for (const query of [q.toSQL(), q.toSQL({ pretty: true })]) {
    expect(await run(query.sql, query.params)).toEqual([{ id: 1 }, { id: 2 }])
  }
}

async function selectsWithoutFrom(db: AnyDb, run: Run): Promise<void> {
  const q = db.select(() => ({ one: val(1), s: val("x") }))
  const { sql: text, params } = q.toSQL()
  for (const rows of [await run(text, params), await run(q.toDebugSQL())]) {
    expect(rows.map((r) => ({ one: Number(r.one), s: r.s }))).toEqual([{ one: 1, s: "x" }])
  }
}

describe.skipIf(!enabled)(`debug SQL on ${flavor}`, () => {
  let connection: any
  const run: Run = async (text, params = []) => (await connection.query(text, [...params]))[0]

  beforeAll(async () => {
    const mysql2 = (await import("mysql2/promise" as string)) as any
    connection = await mysql2.createConnection({
      host: "127.0.0.1",
      port: livePorts[flavor],
      user: "root",
      password: "sumak",
      allowPublicKeyRetrieval: true,
      charset: "utf8mb4",
    })
    await run("DROP DATABASE IF EXISTS sumak_debug_sql")
    await run("CREATE DATABASE sumak_debug_sql CHARACTER SET utf8mb4")
    await run("USE sumak_debug_sql")
    await run(
      "CREATE TABLE dbg_items (id INT PRIMARY KEY, name VARCHAR(50) NOT NULL, active BOOLEAN, at DATETIME(3), payload VARBINARY(16), big BIGINT)",
    )
  })
  afterAll(async () => {
    await run("DROP DATABASE IF EXISTS sumak_debug_sql")
    await connection.end()
  })

  it("writes dates and bytes as the bound values", () => writesTheSameRow(mysqlDb, run))
  it("selects the same rows", () => selectsTheSameRows(mysqlDb, run))
  it("runs a SELECT with no FROM", () => selectsWithoutFrom(mysqlDb, run))
})

describe.skipIf(!withMssql)("debug SQL on SQL Server", () => {
  let pool: any
  const run: Run = async (text, params = []) => {
    const request = pool.request()
    params.forEach((value, i) => {
      request.input(`p${i}`, value instanceof Uint8Array ? Buffer.from(value) : value)
    })
    return (await request.query(text)).recordset
  }

  beforeAll(async () => {
    const mssql = (await import("mssql" as string)) as any
    const { ConnectionPool } = mssql.default ?? mssql
    pool = new ConnectionPool({
      server: "127.0.0.1",
      port: livePorts.mssql,
      user: "SA",
      password: "SumakTest1!",
      database: "master",
      options: { trustServerCertificate: true, encrypt: false },
    })
    await pool.connect()
    await run("DROP TABLE IF EXISTS dbg_items")
    await run(
      "CREATE TABLE dbg_items (id INT PRIMARY KEY, name NVARCHAR(50) NOT NULL, active BIT, at DATETIME2(3), payload VARBINARY(16), big BIGINT)",
    )
  })
  afterAll(async () => {
    await run("DROP TABLE IF EXISTS dbg_items")
    await pool.close()
  })

  it("writes dates and bytes as the bound values", () =>
    writesTheSameRow(mssqlDb as never as AnyDb, run))
  it("selects the same rows", () => selectsTheSameRows(mssqlDb as never as AnyDb, run))
  it("runs a SELECT with no FROM", () => selectsWithoutFrom(mssqlDb as never as AnyDb, run))
})
