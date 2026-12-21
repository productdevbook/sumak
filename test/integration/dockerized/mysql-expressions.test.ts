import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import type { Dialect } from "../../../src/dialect/types.ts"
import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { val } from "../../../src/query/expression.ts"
import {
  atan2,
  concatWs,
  dateDiff,
  jsonContains,
  left,
  lpad,
  random,
  repeat,
  right,
  rpad,
  trunc,
} from "../../../src/query/functions.ts"
import { integer, json, timestamp, varchar } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"

const schema = defineSchema({
  tables: {
    docs: {
      id: integer().primaryKey(),
      doc: json().notNull(),
      name: varchar(20).notNull(),
      at: timestamp().notNull(),
    },
  },
})

const connectDb = () => sumak({ dialect, schema, driver: mysql2Driver(pool) })

let pool: any
let dialect: Dialect = mysqlDialect()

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
    connectionLimit: 1,
  }
  const admin = mysql2.createPool(config)
  await admin.query("DROP DATABASE IF EXISTS sumak_expressions")
  await admin.query("CREATE DATABASE sumak_expressions CHARACTER SET utf8mb4")
  await admin.end()
  pool = mysql2.createPool({ ...config, database: "sumak_expressions" })
  const [info] = await pool.query("SELECT VERSION() AS v")
  const version = /^(\d+\.\d+)/.exec(info[0].v)![1]!
  dialect = mysqlDialect(/mariadb/i.test(info[0].v) ? { flavor: "mariadb", version } : { version })
  await pool.query(
    "CREATE TABLE docs (id int PRIMARY KEY, doc json NOT NULL, name varchar(20) NOT NULL, at datetime NOT NULL)",
  )
  await pool.query(
    `INSERT INTO docs VALUES
      (1, '[[1,2]]', 'b', '2024-12-31 23:59:59'),
      (2, '[{"a":1,"b":2}]', 'A', '2024-02-29 00:00:00'),
      (3, '{"a":[1,2]}', 'a', '2025-01-01 00:00:00'),
      (4, '{"a":{"b":1,"c":2}}', 'B', '2025-01-01 00:00:00')`,
  )
})

afterAll(async () => {
  if (enabled) await pool.end()
})

describe.skipIf(!enabled)("expression functions on a live MySQL or MariaDB", () => {
  it("JSON_CONTAINS finds a candidate inside an array element, unlike PostgreSQL's @>", async () => {
    const matching = async (candidate: unknown) => {
      const rows = await connectDb()
        .selectFrom("docs")
        .select("id")
        .where(({ docs }) => jsonContains(docs.doc, candidate))
        .orderBy("id")
        .many()
      return rows.map((r) => r.id)
    }
    expect(await matching([1])).toEqual([1])
    expect(await matching({ a: 1 })).toEqual([2, 3])
    expect(await matching({ a: { b: 1 } })).toEqual([4])
    expect(await matching({ a: { b: 2 } })).toEqual([])
  })

  it("the string and math functions", async () => {
    const row = await connectDb()
      .selectFrom("docs")
      .select(({ docs }) => ({
        lpad: lpad(docs.name, 3, "*"),
        rpad: rpad(docs.name, 3, "*"),
        left: left(val("abc"), 2),
        right: right(val("abc"), 2),
        repeat: repeat(docs.name, 3),
        ws: concatWs("-", docs.name, null, "x"),
        trunc: trunc(val(-1.79), 1),
        atan2: atan2(1, 1),
        random: random(),
      }))
      .where(({ docs }) => docs.id.eq(1))
      .one()
    expect(row).toMatchObject({
      lpad: "**b",
      rpad: "b**",
      left: "ab",
      right: "bc",
      repeat: "bbb",
      ws: "b-x",
      atan2: expect.closeTo(Math.PI / 4, 10),
    })
    expect(Number(row.trunc)).toBe(-1.7)
    expect(row.random).toBeGreaterThanOrEqual(0)
    expect(row.random).toBeLessThan(1)
  })

  it("dateDiff counts the boundaries crossed, in both directions", async () => {
    const to = new Date("2025-01-01T00:00:00.000Z")
    const row = await connectDb()
      .selectFrom("docs")
      .select(({ docs }) => ({
        day: dateDiff("day", docs.at, to),
        month: dateDiff("month", docs.at, to),
        year: dateDiff("year", docs.at, to),
        back: dateDiff("month", to, docs.at),
      }))
      .where(({ docs }) => docs.id.eq(1))
      .one()
    expect(row).toEqual({ day: 1, month: 1, year: 1, back: -1 })
  })

  it("collate() changes the comparison and the order", async () => {
    const db = connectDb()
    const same = await db
      .selectFrom("docs")
      .select("id")
      .where(({ docs }) => docs.name.collate("utf8mb4_bin").eq("a"))
      .many()
    expect(same).toEqual([{ id: 3 }])
    const ordered = await db
      .selectFrom("docs")
      .select("name")
      .orderBy(({ docs }) => docs.name.collate("utf8mb4_bin").asc())
      .many()
    expect(ordered.map((r) => r.name)).toEqual(["A", "B", "a", "b"])
  })
})
