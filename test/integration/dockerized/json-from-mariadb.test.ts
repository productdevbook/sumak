import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { ResultDecodeError } from "../../../src/errors.ts"
import { jsonAgg } from "../../../src/mysql.ts"
import { column } from "../../../src/query/expression.ts"
import { jsonArrayFrom, jsonObjectFrom } from "../../../src/query/json-from.ts"
import { integer, text } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"
import { jsonRelationCases } from "../../helpers/json-relations.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"
const DATABASE = "sumak_json_from"
const PACKET = 1048576

let admin: any
let pool: any
let small: any
let version = "10.11"
let packet = 0

const connect = (create: (cfg: unknown) => any, database?: string) =>
  create({
    host: "127.0.0.1",
    port: Number(env?.LIVE_MARIADB_PORT ?? 3308),
    user: "root",
    password: "sumak",
    connectionLimit: 1,
    ...(database === undefined ? {} : { database }),
  })

beforeAll(async () => {
  if (!enabled) return
  const mysql2 = (await import("mysql2/promise" as string)) as { createPool: (cfg: unknown) => any }
  admin = connect(mysql2.createPool)
  await admin.query(`CREATE DATABASE IF NOT EXISTS ${DATABASE}`)
  const [rows] = await admin.query("SELECT VERSION() AS v, @@global.max_allowed_packet AS p")
  version = /^(\d+\.\d+)/.exec(rows[0].v)![1]!
  packet = Number(rows[0].p)
  pool = connect(mysql2.createPool, DATABASE)
})

afterAll(async () => {
  if (!enabled) return
  await small?.end()
  await pool?.end()
  await admin.query(`SET GLOBAL max_allowed_packet = ${packet}`)
  await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`)
  await admin.end()
})

describe.skipIf(!enabled)("nested rows on MariaDB", () => {
  jsonRelationCases("mariadb", async () => ({
    dialect: mysqlDialect({ flavor: "mariadb", version }),
    driver: mysql2Driver(pool),
  }))

  describe("a JSON aggregate over the limits of the server", () => {
    const schema = defineSchema({
      tables: {
        jr_parents: { id: integer().primaryKey() },
        jr_big: { id: integer().primaryKey(), parentId: integer().notNull(), body: text() },
      },
    })
    const dbOn = (on: any): any =>
      sumak({
        dialect: mysqlDialect({ flavor: "mariadb", version }),
        driver: mysql2Driver(on),
        schema,
      })

    beforeAll(async () => {
      if (!enabled) return
      await pool.query("CREATE TABLE jr_parents (id int PRIMARY KEY)")
      await pool.query("CREATE TABLE jr_big (id int PRIMARY KEY, parentId int, body longtext)")
      await pool.query("INSERT INTO jr_parents VALUES (1), (2)")
      for (let id = 0; id < 40; id++) {
        await pool.query("INSERT INTO jr_big VALUES (?, 1, REPEAT('x', 51200))", [id])
      }
      await pool.query("INSERT INTO jr_big VALUES (100, 2, 'short')")
      await admin.query(`SET GLOBAL max_allowed_packet = ${PACKET}`)
      const mysql2 = (await import("mysql2/promise" as string)) as {
        createPool: (cfg: unknown) => any
      }
      small = connect(mysql2.createPool, DATABASE)
    })

    const children = (db: any) =>
      db
        .selectFrom("jr_big")
        .select("id", "body")
        .where(({ jr_big }: any) => jr_big.parentId.eq(column("id", "jr_parents")))
        .orderBy("id")

    it("returns every row where group_concat_max_len would cut them", async () => {
      const row = await dbOn(pool)
        .selectFrom("jr_parents")
        .select("id")
        .select({ rows: jsonArrayFrom(children(dbOn(pool)).limit(30)) })
        .where(({ jr_parents }: any) => jr_parents.id.eq(1))
        .one()
      expect(row).toEqual({ id: 1, rows: expect.any(Array) })
      expect(row.rows).toHaveLength(30)
      expect(row.rows.at(-1)).toEqual({ id: 29, body: "x".repeat(51200) })
    })

    it("throws when max_allowed_packet cut the JSON", async () => {
      const db = dbOn(small)
      const one = db.selectFrom("jr_parents").where(({ jr_parents }: any) => jr_parents.id.eq(1))
      const array = one.select({ rows: jsonArrayFrom(children(db)) })
      await expect(array.many()).rejects.toBeInstanceOf(ResultDecodeError)
      const nested = one.select({
        first: jsonObjectFrom(
          db
            .selectFrom("jr_parents")
            .select("id")
            .select({ rows: jsonArrayFrom(children(db)) }),
        ),
      })
      await expect(nested.many()).rejects.toBeInstanceOf(ResultDecodeError)
      const flat = db
        .selectFrom("jr_big")
        .select(({ jr_big }: any) => ({ b: jsonAgg(jr_big.body) }))
      await expect(flat.many()).rejects.toBeInstanceOf(ResultDecodeError)
    })

    it("reads the rows that fit on the same connection", async () => {
      const db = dbOn(small)
      const row = await db
        .selectFrom("jr_parents")
        .select({ rows: jsonArrayFrom(children(db)) })
        .where(({ jr_parents }: any) => jr_parents.id.eq(2))
        .one()
      expect(row).toEqual({ rows: [{ id: 100, body: "short" }] })
    })
  })
})
