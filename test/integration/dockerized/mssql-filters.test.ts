import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { mssqlDialect } from "../../../src/dialect/mssql.ts"
import { mssqlDriver } from "../../../src/drivers/mssql.ts"
import { integer, varchar } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"

const schema = defineSchema({
  tables: {
    msf_rows: {
      id: integer().primaryKey(),
      name: varchar(40).notNull(),
      age: integer(),
    },
  },
})

let pool: any

const open = () =>
  sumak({ dialect: mssqlDialect(), driver: mssqlDriver(pool, { types: pool.types }), schema })

beforeAll(async () => {
  if (!enabled) return
  const mssql = (await import("mssql" as string)).default as any
  pool = new mssql.ConnectionPool({
    server: "127.0.0.1",
    port: Number(env?.LIVE_MSSQL_PORT ?? 1434),
    user: "SA",
    password: "SumakTest1!",
    database: "master",
    options: { trustServerCertificate: true, encrypt: false },
  })
  await pool.connect()
  pool.types = mssql
  await pool.request().query("DROP TABLE IF EXISTS msf_rows")
  await pool
    .request()
    .query("CREATE TABLE msf_rows (id int PRIMARY KEY, name varchar(40) NOT NULL, age int)")
  await pool
    .request()
    .input("name", "a\\c")
    .query(
      "INSERT INTO msf_rows VALUES (1, '50%', 10), (2, '500', 20), (3, 'a_c', 20), (4, 'a[b]c', 30), (5, @name, NULL)",
    )
})

afterAll(async () => {
  if (!enabled) return
  await pool.request().query("DROP TABLE IF EXISTS msf_rows")
  await pool.close()
})

describe.runIf(enabled)("filters and counts on a live server", () => {
  const ids = async (query: { many(): Promise<{ id: number }[]> }) =>
    (await query.many()).map((r) => r.id)
  const rows = () => open().selectFrom("msf_rows").select("id").orderBy("id")

  it("contains, startsWith and endsWith match the text literally", async () => {
    expect(await ids(rows().where(({ msf_rows: r }) => r.name.contains("0%")))).toEqual([1])
    expect(await ids(rows().where(({ msf_rows: r }) => r.name.contains("_")))).toEqual([3])
    expect(await ids(rows().where(({ msf_rows: r }) => r.name.contains("[b]")))).toEqual([4])
    expect(await ids(rows().where(({ msf_rows: r }) => r.name.contains("\\")))).toEqual([5])
    expect(await ids(rows().where(({ msf_rows: r }) => r.name.startsWith("50")))).toEqual([1, 2])
    expect(await ids(rows().where(({ msf_rows: r }) => r.name.endsWith("c")))).toEqual([3, 4, 5])
  })

  it("whereEq filters by values and by NULL", async () => {
    expect(await ids(rows().whereEq({ age: 20 }))).toEqual([2, 3])
    expect(await ids(rows().whereEq({ age: 20, name: "a_c" }))).toEqual([3])
    expect(await ids(rows().whereEq({ age: null }))).toEqual([5])
  })

  it("counts a table and what a query returns", async () => {
    const db = open()
    expect(await db.count("msf_rows")).toBe(5)
    expect(await db.count("msf_rows", ({ msf_rows: r }) => r.age.eq(20))).toBe(2)
    expect(await rows().count()).toBe(5)
    expect(await rows().limit(3).count()).toBe(3)
    expect(await rows().limit(3).offset(4).count()).toBe(1)
    const ages = db.selectFrom("msf_rows").select("age")
    expect(await ages.distinct().count()).toBe(4)
    expect(await ages.groupBy("age").count()).toBe(4)
    expect(await ages.union(db.selectFrom("msf_rows").select("age")).count()).toBe(4)
    expect(
      await db
        .with("m", db.selectFrom("msf_rows").select("id").whereEq({ age: 20 }))
        .selectFrom("m")
        .select("id")
        .count(),
    ).toBe(2)
  })
})
