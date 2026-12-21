import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { ResultDecodeError } from "../../../src/errors.ts"
import { jsonAgg } from "../../../src/mysql.ts"
import { scalar } from "../../../src/query/expression.ts"
import { integer, json, serial, text } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"
const DATABASE = "sumak_json_aggregate"
const SIZE = 50_000

const schema = defineSchema({
  tables: {
    mja_rows: {
      id: serial().primaryKey(),
      n: integer().notNull(),
      body: text(),
      doc: json<{ n: string }>(),
    },
    mja_out: { id: serial().primaryKey(), doc: text() },
  },
})

let pool: any
const db = () =>
  sumak({ dialect: mysqlDialect({ flavor: "mariadb" }), driver: mysql2Driver(pool), schema })

beforeAll(async () => {
  if (!enabled) return
  const mysql2 = (await import("mysql2/promise" as string)) as {
    createPool: (cfg: unknown) => any
  }
  const config = {
    host: "127.0.0.1",
    port: Number(env?.LIVE_MARIADB_PORT ?? 3308),
    user: "root",
    password: "sumak",
  }
  const admin = mysql2.createPool(config)
  await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`)
  await admin.query(`CREATE DATABASE ${DATABASE}`)
  await admin.end()
  pool = mysql2.createPool({ ...config, database: DATABASE, connectionLimit: 2 })
  await pool.query(
    "CREATE TABLE mja_rows (id int primary key auto_increment, n int not null, body longtext, doc json)",
  )
  await pool.query("CREATE TABLE mja_out (id int primary key auto_increment, doc longtext)")
  await pool.query(
    `INSERT INTO mja_rows (n, body, doc) SELECT seq, REPEAT('x', ${SIZE}), '{"n":9007199254740993}' FROM seq_1_to_400`,
  )
}, 60_000)

afterAll(async () => {
  if (!enabled) return
  await pool.query(`DROP DATABASE ${DATABASE}`)
  await pool.end()
})

describe.skipIf(!enabled)("jsonAgg on MariaDB", () => {
  const bodies = (upTo: number) =>
    db()
      .selectFrom("mja_rows")
      .select(({ mja_rows }) => ({ bodies: jsonAgg(mja_rows.body) }))
      .where(({ mja_rows }) => mja_rows.n.lte(upTo))

  it("returns every row past the default group_concat_max_len, which cuts it without the prefix", async () => {
    const [cut] = await pool.query(
      "SELECT LENGTH(JSON_ARRAYAGG(body)) AS size FROM mja_rows WHERE n <= 40",
    )
    expect(cut[0].size).toBeLessThan(40 * SIZE)
    const row = await bodies(40).one()
    expect(row.bodies).toHaveLength(40)
    expect(row.bodies!.every((b) => b?.length === SIZE)).toBe(true)
    expect(Object.keys(row)).toEqual(["bodies"])
  })

  it("throws instead of returning an aggregate cut at max_allowed_packet", async () => {
    const [found] = await pool.query("SELECT @@max_allowed_packet AS size")
    expect(found[0].size).toBeLessThan(400 * SIZE)
    await expect(bodies(400).many()).rejects.toBeInstanceOf(ResultDecodeError)
    await expect(
      db()
        .selectFrom("mja_rows")
        .select({ x: scalar(bodies(400)) })
        .where(({ mja_rows }) => mja_rows.n.eq(1))
        .many(),
    ).rejects.toBeInstanceOf(ResultDecodeError)
    await expect(
      db()
        .selectFrom("mja_rows")
        .select(({ mja_rows }) => ({ bodies: mja_rows.doc }))
        .where(({ mja_rows }) => mja_rows.n.eq(1))
        .unionAll(bodies(400) as never)
        .many(),
    ).rejects.toBeInstanceOf(ResultDecodeError)
  })

  it("groups, nests, unites and keeps the other JSON columns parsed", async () => {
    const d = db()
    const agg = d
      .selectFrom("mja_rows")
      .select(({ mja_rows }) => ({ ns: jsonAgg(mja_rows.n) }))
      .where(({ mja_rows }) => mja_rows.n.lte(2))
    expect(
      await d
        .selectFrom("mja_rows")
        .select(({ mja_rows }) => ({ n: mja_rows.n, ns: jsonAgg(mja_rows.n) }))
        .where(({ mja_rows }) => mja_rows.n.lte(2))
        .groupBy("n")
        .orderBy("n")
        .many(),
    ).toEqual([
      { n: 1, ns: [1] },
      { n: 2, ns: [2] },
    ])
    expect(
      await d
        .selectFrom("mja_rows")
        .select(({ mja_rows }) => ({ doc: mja_rows.doc, ns: scalar(agg) }))
        .where(({ mja_rows }) => mja_rows.n.eq(1))
        .one(),
    ).toEqual({ doc: { n: "9007199254740993" }, ns: [1, 2] })
    expect(await d.selectFrom(agg.as("t")).select("ns").many()).toEqual([{ ns: [1, 2] }])
    expect(await agg.unionAll(agg).many()).toEqual([{ ns: [1, 2] }, { ns: [1, 2] }])
  })

  it("runs in a write, which keeps its insertId", async () => {
    const d = db()
    const result = await d
      .insertInto("mja_out")
      .fromSelect(
        ["doc"],
        d
          .selectFrom("mja_rows")
          .select(({ mja_rows }) => ({ doc: jsonAgg(mja_rows.body) }))
          .where(({ mja_rows }) => mja_rows.n.lte(40)) as never,
      )
      .exec()
    expect(result).toEqual({ affected: 1, insertId: 1 })
    const [found] = await pool.query("SELECT JSON_LENGTH(doc) AS n FROM mja_out")
    expect(found[0].n).toBe(40)
  })
})
