import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { mysqlDialect } from "../../src/dialect/mysql.ts"
import type { Mysql2Pool } from "../../src/drivers/mysql2.ts"
import { mysql2Driver } from "../../src/drivers/mysql2.ts"
import { bigint, boolean, integer, json, serial, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

/**
 * Decoding on a real MySQL server; wakes up only when `MYSQL_URL` points at a reachable one.
 * `mysql2` is imported at run time so the suite skips cleanly without it.
 */
const MYSQL_URL = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
  ?.env?.MYSQL_URL
const enabled = !!MYSQL_URL

const tables = {
  decode_rows: {
    id: serial().primaryKey(),
    flag: boolean(),
    doc: json<{ a: number[] }>(),
    at: timestamp(),
    big: bigint(),
    n: integer(),
  },
}

let pool: Mysql2Pool & { end(): Promise<void> }

beforeAll(async () => {
  if (!enabled) return
  const moduleName = "mysql2/promise"
  const mysql = (await import(moduleName)) as { createPool: (url: string) => typeof pool }
  pool = mysql.createPool(MYSQL_URL!)
  await pool.query("DROP TABLE IF EXISTS decode_rows")
  await pool.query(`
    CREATE TABLE decode_rows (
      id INT AUTO_INCREMENT PRIMARY KEY,
      flag TINYINT(1),
      doc JSON,
      at DATETIME(3),
      big BIGINT,
      n INT
    )
  `)
})

afterAll(async () => {
  if (!enabled) return
  await pool.query("DROP TABLE IF EXISTS decode_rows")
  await pool.end()
})

describe.skipIf(!enabled)("MySQL rows are decoded from the schema", () => {
  it("returns tinyint(1) as a boolean and JSON as an object", async () => {
    const db = sumak({
      dialect: mysqlDialect(),
      driver: mysql2Driver(pool),
      schema: defineSchema({ tables }),
    })
    await db
      .insertInto("decode_rows")
      .values({ flag: true, doc: { a: [1, 2] }, at: new Date(0), big: 9007199254740993n, n: 3 })
      .exec()
    const row = await db.selectFrom("decode_rows").selectAll().one()
    expect(row.flag).toBe(true)
    expect(row.doc).toEqual({ a: [1, 2] })
    expect(typeof row.doc).toBe("object")
    expect(row.at).toEqual(new Date(0))
    expect(row.big).toBe(9007199254740993n)
    expect(row.n).toBe(3)
  })

  it("filters by a boolean and a Date", async () => {
    const db = sumak({
      dialect: mysqlDialect(),
      driver: mysql2Driver(pool),
      schema: defineSchema({ tables }),
    })
    const rows = await db
      .selectFrom("decode_rows")
      .select("id")
      .where(({ decode_rows }) => decode_rows.flag.eq(true))
      .where(({ decode_rows }) => decode_rows.at.eq(new Date(0)))
      .many()
    expect(rows.length).toBeGreaterThan(0)
  })
})
