import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { integer, varchar } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"

const schema = defineSchema({
  tables: {
    mf_rows: {
      id: integer().primaryKey(),
      name: varchar(40).notNull(),
      age: integer(),
    },
  },
})

let pool: any
let mariadb = false
let version = "8.4"

const open = () =>
  sumak({
    dialect: mysqlDialect(mariadb ? { flavor: "mariadb", version } : { version }),
    driver: mysql2Driver(pool),
    schema,
  })

beforeAll(async () => {
  if (!enabled) return
  const mysql2 = (await import("mysql2/promise" as string)) as {
    createPool: (cfg: unknown) => any
  }
  const config = {
    host: "127.0.0.1",
    port: Number(env?.SUMAK_UPSERT_PORT ?? 3307),
    user: "root",
    password: "sumak",
    allowPublicKeyRetrieval: true,
    connectionLimit: 2,
  }
  const admin = mysql2.createPool(config)
  await admin.query("CREATE DATABASE IF NOT EXISTS sumak_filters")
  await admin.end()
  pool = mysql2.createPool({ ...config, database: "sumak_filters" })
  const [info] = await pool.query("SELECT VERSION() AS v")
  mariadb = /mariadb/i.test(info[0].v)
  version = /^(\d+\.\d+)/.exec(info[0].v)![1]!
  await pool.query("DROP TABLE IF EXISTS mf_rows")
  await pool.query("CREATE TABLE mf_rows (id int PRIMARY KEY, name varchar(40) NOT NULL, age int)")
  await pool.query(
    "INSERT INTO mf_rows VALUES (1, '50%', 10), (2, '500', 20), (3, 'a_c', 20), (4, 'a[b]c', 30), (5, ?, NULL)",
    ["a\\c"],
  )
})

afterAll(async () => {
  if (!enabled) return
  await pool.query("DROP DATABASE IF EXISTS sumak_filters")
  await pool.end()
})

describe.runIf(enabled)("filters and counts on a live server", () => {
  const ids = async (query: { many(): Promise<{ id: number }[]> }) =>
    (await query.many()).map((r) => r.id)
  const rows = () => open().selectFrom("mf_rows").select("id").orderBy("id")

  it("contains, startsWith and endsWith match the text literally", async () => {
    expect(await ids(rows().where(({ mf_rows: r }) => r.name.contains("0%")))).toEqual([1])
    expect(await ids(rows().where(({ mf_rows: r }) => r.name.contains("_")))).toEqual([3])
    expect(await ids(rows().where(({ mf_rows: r }) => r.name.contains("[b]")))).toEqual([4])
    expect(await ids(rows().where(({ mf_rows: r }) => r.name.contains("\\")))).toEqual([5])
    expect(await ids(rows().where(({ mf_rows: r }) => r.name.startsWith("50")))).toEqual([1, 2])
    expect(await ids(rows().where(({ mf_rows: r }) => r.name.endsWith("c")))).toEqual([3, 4, 5])
  })

  it("whereEq filters by values and by NULL", async () => {
    expect(await ids(rows().whereEq({ age: 20 }))).toEqual([2, 3])
    expect(await ids(rows().whereEq({ age: 20, name: "a_c" }))).toEqual([3])
    expect(await ids(rows().whereEq({ age: null }))).toEqual([5])
  })

  it("counts a table and what a query returns", async () => {
    const db = open()
    expect(await db.count("mf_rows")).toBe(5)
    expect(await db.count("mf_rows", ({ mf_rows: r }) => r.age.eq(20))).toBe(2)
    expect(await rows().count()).toBe(5)
    expect(await rows().limit(3).count()).toBe(3)
    expect(await rows().limit(3).offset(4).count()).toBe(1)
    const ages = db.selectFrom("mf_rows").select("age")
    expect(await ages.distinct().count()).toBe(4)
    expect(await ages.groupBy("age").count()).toBe(4)
    expect(await ages.union(db.selectFrom("mf_rows").select("age")).count()).toBe(4)
    expect(
      await db
        .with("m", db.selectFrom("mf_rows").select("id").whereEq({ age: 20 }))
        .selectFrom("m")
        .select("id")
        .count(),
    ).toBe(2)
  })

  it("binds the limit of a SELECT, an UPDATE and a DELETE", async () => {
    const db = open()
    expect(await ids(rows().limit(2).offset(1))).toEqual([2, 3])
    expect(await ids(rows().limit(0))).toEqual([])
    const update = db.update("mf_rows").set({ age: 99 }).allRows().orderBy("id").limit(2)
    expect((await update.exec()).affected).toBe(2)
    expect(await db.count("mf_rows", ({ mf_rows: r }) => r.age.eq(99))).toBe(2)
    const remove = db.deleteFrom("mf_rows").allRows().orderBy("id").limit(2)
    expect((await remove.exec()).affected).toBe(2)
    expect(await ids(rows())).toEqual([3, 4, 5])
  })
})
