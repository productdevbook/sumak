import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { IdentifierTooLongError, ParameterLimitError } from "../../../src/errors.ts"
import { integer, serial } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const port = Number(env?.LIVE_LIMITS_PORT ?? 0)
const enabled = env?.INTEGRATION_DB === "1" && port > 0
const flavor = env?.LIVE_LIMITS_FLAVOR === "mariadb" ? "mariadb" : "mysql"

let pool: any
let db: any

const schema = defineSchema({
  tables: { lim_events: { id: serial().primaryKey(), userRef: integer().name("user_ref") } },
})

const ids = (n: number) => Array.from({ length: n }, (_, i) => i)
const select = (n: number) =>
  db
    .selectFrom("lim_events")
    .select("id")
    .where(({ lim_events }: any) => lim_events.id.in(ids(n)))

beforeAll(async () => {
  if (!enabled) return
  const mysql2 = (await import("mysql2/promise" as string)) as {
    createPool: (cfg: unknown) => any
  }
  pool = mysql2.createPool({
    host: "127.0.0.1",
    port,
    user: "root",
    password: "sumak",
    database: "sumak_test",
    connectionLimit: 2,
    allowPublicKeyRetrieval: true,
  })
  db = sumak({
    dialect: mysqlDialect(flavor === "mariadb" ? { flavor: "mariadb", version: "10.11" } : {}),
    driver: mysql2Driver(pool),
    schema,
  })
  await pool.query("DROP TABLE IF EXISTS lim_events")
  await pool.query("CREATE TABLE lim_events (id int AUTO_INCREMENT PRIMARY KEY, user_ref int)")
})

afterAll(async () => {
  if (!enabled) return
  await pool.query("DROP TABLE IF EXISTS lim_events")
  await pool.end()
})

describe.runIf(enabled)(`limits on a live ${flavor} server`, () => {
  it("runs 65535 parameters, and the server refuses 65536 as sumak does", async () => {
    await expect(select(65535).many()).resolves.toEqual([])
    await expect(select(65536).many()).rejects.toBeInstanceOf(ParameterLimitError)
    await expect(
      pool.execute(
        `SELECT 1 WHERE 1 IN (${Array.from({ length: 65536 }, () => "?").join(",")})`,
        ids(65536).map(() => 1),
      ),
    ).rejects.toMatchObject({ code: "ER_PS_MANY_PARAM" })
  })

  it("counts a name in characters, not bytes", async () => {
    const long = "é".repeat(64)
    await pool.query(`CREATE TABLE \`${long}\` (id int)`)
    await pool.query(`DROP TABLE \`${long}\``)
    const accepted = db
      .selectFrom("lim_events")
      .select(({ lim_events }: any) => ({ [long]: lim_events.id }))
      .toSQL()
    expect(accepted.sql).toContain(long)
  })

  it("refuses a table name of 65 characters, as the server does", async () => {
    const too = "t".repeat(65)
    await expect(pool.query(`CREATE TABLE \`${too}\` (id int)`)).rejects.toThrow()
    const sized = sumak({
      dialect: mysqlDialect(flavor === "mariadb" ? { flavor: "mariadb", version: "10.11" } : {}),
      schema: defineSchema({ tables: { [too]: { id: serial().primaryKey() } } }),
    })
    expect(() =>
      sized
        .selectFrom(too as never)
        .select("id" as never)
        .toSQL(),
    ).toThrow(IdentifierTooLongError)
  })

  it("accepts an alias of 255 characters, which the server runs", async () => {
    const alias = "a".repeat(255)
    const [rows] = await pool.query(`SELECT 1 AS \`${alias}\``)
    expect(Object.keys(rows[0]!)).toHaveLength(1)
    const q = db
      .selectFrom("lim_events")
      .select(({ lim_events }: any) => ({ [alias]: lim_events.id }))
      .toSQL()
    expect(q.sql).toContain(alias)
    expect(() =>
      db
        .selectFrom("lim_events")
        .select(({ lim_events }: any) => ({ [alias + "a"]: lim_events.id }))
        .toSQL(),
    ).toThrow(IdentifierTooLongError)
  })
})
