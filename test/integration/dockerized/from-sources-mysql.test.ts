import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { defineSchema, integer, json, sumak, varchar } from "../../../src/index.ts"
import { jsonElements, mysqlDialect } from "../../../src/mysql.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"

const schema = defineSchema({
  tables: {
    fs_people: {
      id: integer().primaryKey(),
      name: varchar(50).notNull(),
      tags: json<string[]>().notNull(),
      scores: json<number[]>().notNull(),
    },
  },
})

let pool: any
let mariadb = false
let db: any

beforeAll(async () => {
  if (!enabled) return
  const mysql2 = (await import("mysql2/promise" as string)) as {
    createConnection: (cfg: unknown) => Promise<any>
    createPool: (cfg: unknown) => any
  }
  const server = {
    host: "127.0.0.1",
    port: Number(env?.SUMAK_UPSERT_PORT ?? 3307),
    user: "root",
    password: "sumak",
    allowPublicKeyRetrieval: true,
  }
  const setup = await mysql2.createConnection(server)
  await setup.query("CREATE DATABASE IF NOT EXISTS sumak_from_sources")
  await setup.end()
  pool = mysql2.createPool({ ...server, database: "sumak_from_sources", connectionLimit: 2 })
  const [info] = await pool.query("SELECT VERSION() AS v")
  mariadb = /mariadb/i.test(info[0].v)
  const version = /^(\d+\.\d+)/.exec(info[0].v)![1]!
  db = sumak({
    dialect: mysqlDialect(mariadb ? { flavor: "mariadb", version } : { version }),
    driver: mysql2Driver(pool),
    schema,
  })
  await pool.query("DROP TABLE IF EXISTS fs_people")
  await pool.query(
    "CREATE TABLE fs_people (id INT PRIMARY KEY, name VARCHAR(50) NOT NULL, tags JSON NOT NULL, scores JSON NOT NULL, INDEX fs_people_name (name))",
  )
  await pool.query(
    `INSERT INTO fs_people VALUES (1, 'ann', '["x","y"]', '[3,5]'), (2, 'bob', '[]', '[]')`,
  )
})

afterAll(async () => {
  if (!enabled) return
  await pool.query("DROP DATABASE IF EXISTS sumak_from_sources")
  await pool.end()
})

describe.skipIf(!enabled)("FROM sources on MySQL and MariaDB", () => {
  it("jsonElements() reads the column of the table to its left", async () => {
    expect(
      await db
        .selectFrom("fs_people")
        .crossJoinLateral(({ fs_people }: any) =>
          jsonElements(fs_people.tags, { type: "text" }).as("t"),
        )
        .select("name", "value")
        .orderBy("value")
        .many(),
    ).toEqual([
      { name: "ann", value: "x" },
      { name: "ann", value: "y" },
    ])
    expect(
      await db
        .selectFrom("fs_people")
        .leftJoinLateral(({ fs_people }: any) =>
          jsonElements(fs_people.scores, { type: "integer" }).as("s"),
        )
        .select("name", "value")
        .orderBy("name")
        .orderBy("value")
        .many(),
    ).toEqual([
      { name: "ann", value: 3 },
      { name: "ann", value: 5 },
      { name: "bob", value: null },
    ])
  })

  it("binds a plain array, and returns JSON elements parsed", async () => {
    const values = async (type: "number" | "json", list: unknown[]) =>
      (await db.selectFrom(jsonElements(list, { type }).as("e")).select("value").many()).map(
        (r: any) => r.value,
      )
    expect(await values("number", [1.5, 2])).toEqual([1.5, 2])
    expect(await values("json", [1, "a", { b: [1] }])).toEqual([1, "a", { b: [1] }])
  })

  it("takes index hints, and refuses an index that is not there", async () => {
    const names = (mysql: object) =>
      db
        .selectFrom("fs_people", "p", { hints: { mysql } })
        .select("name")
        .where(({ p }: any) => p.name.eq("ann"))
        .many()
    expect(await names({ useIndex: ["fs_people_name"], ignoreIndex: ["PRIMARY"] })).toEqual([
      { name: "ann" },
    ])
    expect(await names({ forceIndex: ["fs_people_name"] })).toEqual([{ name: "ann" }])
    await expect(names({ useIndex: ["missing"] })).rejects.toThrow()
  })

  it("takes a column list on a CTE", async () => {
    expect(
      await db
        .with("t", db.selectFrom("fs_people").select("id", "name"), { columns: ["id", "name"] })
        .selectFrom("t")
        .select("name")
        .orderBy("id")
        .many(),
    ).toEqual([{ name: "ann" }, { name: "bob" }])
  })
})
