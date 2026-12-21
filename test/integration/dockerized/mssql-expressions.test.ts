import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { mssqlDialect } from "../../../src/dialect/mssql.ts"
import type { Driver } from "../../../src/driver/types.ts"
import { firstValue, lag, lastValue, lead } from "../../../src/query/functions.ts"
import { integer, varchar } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"
import { liveMssqlDialect, liveVersions } from "../../helpers/live-server.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"

const schema = defineSchema({
  tables: { ms_expr: { id: integer().primaryKey(), name: varchar(20).notNull(), n: integer() } },
})

let pool: any
let driver: Driver

const dialect =
  liveVersions.mssql === undefined ? mssqlDialect({ version: 2022 }) : liveMssqlDialect()
const connectDb = () => sumak({ dialect, schema, driver })

beforeAll(async () => {
  if (!enabled) return
  const mssql = (await import("mssql" as string)) as any
  pool = new mssql.ConnectionPool({
    server: "127.0.0.1",
    port: Number(env?.LIVE_MSSQL_PORT ?? 1434),
    user: "SA",
    password: "SumakTest1!",
    database: "master",
    options: { trustServerCertificate: true, encrypt: false },
  })
  await pool.connect()
  const { mssqlDriver } = await import("../../../src/drivers/mssql.ts")
  driver = mssqlDriver(pool, { types: mssql.default ?? mssql })
  await driver.execute("DROP TABLE IF EXISTS ms_expr", [])
  await driver.execute(
    "CREATE TABLE ms_expr (id int PRIMARY KEY, name varchar(20) NOT NULL, n int)",
    [],
  )
  await driver.execute(
    "INSERT INTO ms_expr VALUES (1, 'b', 10), (2, 'A', NULL), (3, 'a', 30), (4, 'B', NULL)",
    [],
  )
})

afterAll(async () => {
  if (!enabled) return
  await driver?.execute("DROP TABLE IF EXISTS ms_expr", [])
  await pool?.close?.()
})

describe.skipIf(!enabled)("collate() and ignoreNulls() on a live SQL Server", () => {
  it("collate() changes the comparison and the order", async () => {
    const db = connectDb()
    const same = await db
      .selectFrom("ms_expr")
      .select("id")
      .where(({ ms_expr: t }) => t.name.collate("Latin1_General_BIN2").eq("a"))
      .many()
    expect(same).toEqual([{ id: 3 }])
    const ordered = await db
      .selectFrom("ms_expr")
      .select("name")
      .orderBy(({ ms_expr: t }) => t.name.collate("Latin1_General_BIN2").asc())
      .many()
    expect(ordered.map((r) => r.name)).toEqual(["A", "B", "a", "b"])
  })

  it("ignoreNulls() skips the null rows, or is refused before SQL Server 2022", async () => {
    const query = connectDb()
      .selectFrom("ms_expr")
      .select(({ ms_expr: t }) => {
        const over = { orderBy: [t.id.asc()] }
        return {
          lag: lag(t.n).ignoreNulls().over(over),
          lead: lead(t.n).ignoreNulls().over(over),
          first: firstValue(t.n).ignoreNulls().over(over),
          last: lastValue(t.n).ignoreNulls().over(over),
        }
      })
      .orderBy("id")
    if (liveVersions.mssql === "2019") {
      expect(() => query.toSQL()).toThrow("IGNORE NULLS")
      return
    }
    expect(await query.many()).toEqual([
      { lag: null, lead: 30, first: 10, last: 10 },
      { lag: 10, lead: 30, first: 10, last: 10 },
      { lag: 10, lead: null, first: 10, last: 30 },
      { lag: 30, lead: null, first: 10, last: 30 },
    ])
  })
})
