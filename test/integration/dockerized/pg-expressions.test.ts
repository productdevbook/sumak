import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { supportsFeature } from "../../../src/dialect/features.ts"
import { pgDialect } from "../../../src/dialect/pg.ts"
import { pgDriver } from "../../../src/drivers/pg.ts"
import {
  cosineDistance,
  firstValue,
  l1Distance,
  l2Distance,
  lag,
  lastValue,
  lead,
  negativeInnerProduct,
  nthValue,
} from "../../../src/query/functions.ts"
import { integer } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { vector } from "../../../src/schema/pg-types.ts"
import { sumak } from "../../../src/sumak.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"
const DATABASE = "sumak_expressions"

const schema = defineSchema({
  tables: { items: { id: integer().primaryKey(), embedding: vector(3), n: integer() } },
})

let pool: any
let version = 0

beforeAll(async () => {
  if (!enabled) return
  const pg = (await import("pg" as string)) as { Pool: new (cfg: unknown) => any }
  const connect = (database: string) =>
    new pg.Pool({
      host: "127.0.0.1",
      port: Number(env?.LIVE_PG_PORT ?? 5433),
      user: "postgres",
      password: "sumak",
      database,
      max: 1,
    })
  const admin = connect("postgres")
  await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`)
  await admin.query(`CREATE DATABASE ${DATABASE}`)
  await admin.end()
  pool = connect(DATABASE)
  const found = await pool.query("SHOW server_version_num")
  version = Math.floor(Number(found.rows[0].server_version_num) / 10000)
  for (const statement of [
    "CREATE EXTENSION vector",
    "CREATE TABLE items (id int PRIMARY KEY, embedding vector(3), n int)",
    "INSERT INTO items VALUES (1, '[1,2,3]', 10), (2, '[9,9,9]', NULL), (3, NULL, 30)",
  ]) {
    await pool.query(statement)
  }
})

afterAll(async () => {
  if (enabled) await pool.end()
})

const connectDb = () => sumak({ dialect: pgDialect({ version }), schema, driver: pgDriver(pool) })

describe.skipIf(!enabled)("pgvector distances on a live PostgreSQL", () => {
  it("answer the four distances as numbers", async () => {
    const other = [3, 2, 1]
    const rows = await connectDb()
      .selectFrom("items")
      .select(({ items }) => ({
        l2: l2Distance(items.embedding, other),
        cosine: cosineDistance(items.embedding, other),
        ip: negativeInnerProduct(items.embedding, other),
        l1: l1Distance(items.embedding, other),
      }))
      .where(({ items }) => items.id.in([1, 3]))
      .orderBy("id")
      .many()
    expect(rows).toEqual([
      { l2: expect.closeTo(2.828, 3), cosine: expect.closeTo(0.2857, 3), ip: -10, l1: 4 },
      { l2: null, cosine: null, ip: null, l1: null },
    ])
  })

  it("order the nearest first, against a value and another column", async () => {
    const db = connectDb()
    const nearest = await db
      .selectFrom("items")
      .select("id")
      .where(({ items }) => items.embedding.isNull({ negate: true }))
      .orderBy(({ items }) => l2Distance(items.embedding, [8, 8, 8]))
      .many()
    expect(nearest).toEqual([{ id: 2 }, { id: 1 }])
    const self = await db
      .selectFrom("items")
      .select(({ items }) => ({ d: l2Distance(items.embedding, items.embedding) }))
      .where(({ items }) => items.id.eq(1))
      .one()
    expect(self).toEqual({ d: 0 })
  })
})

describe.skipIf(!enabled)("ignoreNulls() on a live PostgreSQL", () => {
  it("skips the null rows where the server has it", async () => {
    const query = connectDb()
      .selectFrom("items")
      .select(({ items }) => {
        const over = { orderBy: [items.id.asc()] }
        return {
          lag: lag(items.n).ignoreNulls().over(over),
          lead: lead(items.n).ignoreNulls().over(over),
          first: firstValue(items.n).ignoreNulls().over(over),
          last: lastValue(items.n).ignoreNulls().over(over),
          second: nthValue(items.n, 2).ignoreNulls().over(over),
        }
      })
      .orderBy("id")
    if (!supportsFeature(pgDialect({ version }), "WINDOW_NULL_TREATMENT")) {
      expect(() => query.toSQL()).toThrow(/needs PostgreSQL 19/)
      return
    }
    expect(await query.many()).toEqual([
      { lag: null, lead: 30, first: 10, last: 10, second: null },
      { lag: 10, lead: 30, first: 10, last: 10, second: null },
      { lag: 10, lead: null, first: 10, last: 30, second: 30 },
    ])
  })
})
