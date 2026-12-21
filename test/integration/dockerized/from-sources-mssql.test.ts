import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { mssqlDriver } from "../../../src/drivers/mssql.ts"
import {
  UnsupportedDialectFeatureError,
  defineSchema,
  integer,
  json,
  sumak,
  varchar,
} from "../../../src/index.ts"
import {
  generateSeries,
  jsonElements,
  jsonEntries,
  mssqlDialect,
  stringSplit,
} from "../../../src/mssql.ts"
import { liveMssqlDialect, livePorts, liveVersions } from "../../helpers/live-server.ts"

const enabled =
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
    ?.INTEGRATION_DB === "1"

const schema = defineSchema({
  tables: {
    fs_people: {
      id: integer().primaryKey(),
      name: varchar(50).notNull(),
      tags: json<string[]>().notNull(),
      list: varchar(50),
    },
  },
})

const make = (pool: unknown, types: unknown) =>
  sumak({
    dialect:
      liveVersions.mssql === undefined ? mssqlDialect({ version: 2022 }) : liveMssqlDialect(),
    driver: mssqlDriver(pool as never, { types: types as never }),
    schema,
  })

let pool: any
let db: ReturnType<typeof make>

beforeAll(async () => {
  if (!enabled) return
  const mssql = (await import("mssql" as string)) as {
    ConnectionPool: new (cfg: unknown) => any
    default?: unknown
  }
  pool = new mssql.ConnectionPool({
    server: "127.0.0.1",
    port: livePorts.mssql,
    user: "SA",
    password: "SumakTest1!",
    database: "master",
    options: { trustServerCertificate: true, encrypt: false },
  })
  await pool.connect()
  db = make(pool, mssql.default ?? mssql)
  await pool.request().query("DROP TABLE IF EXISTS fs_people")
  await pool
    .request()
    .query(
      "CREATE TABLE fs_people (id INT PRIMARY KEY, name VARCHAR(50) NOT NULL, tags NVARCHAR(MAX) NOT NULL, list VARCHAR(50), INDEX fs_people_name (name))",
    )
  await pool
    .request()
    .query(`INSERT INTO fs_people VALUES (1, 'ann', N'["x","y"]', 'a,b'), (2, 'bob', N'[]', NULL)`)
})

afterAll(async () => {
  if (!enabled) return
  await pool.request().query("DROP TABLE IF EXISTS fs_people")
  await pool.close()
})

const hasSeries = liveVersions.mssql !== "2019"

describe.skipIf(!enabled)("FROM sources on SQL Server", () => {
  it.runIf(hasSeries)("generateSeries() returns what PostgreSQL returns", async () => {
    const values = async (source: ReturnType<typeof generateSeries>) =>
      (
        await db
          .selectFrom(source.as("d", ["n"]))
          .select("n")
          .orderBy("n")
          .many()
      ).map((r) => r.n)
    expect(await values(generateSeries(1, 3))).toEqual([1, 2, 3])
    expect(await values(generateSeries(3, 1))).toEqual([])
    expect(await values(generateSeries(3, 1, -1))).toEqual([1, 2, 3])
    expect(await values(generateSeries(9_999_999_999, 10_000_000_000))).toEqual([
      9_999_999_999, 10_000_000_000,
    ])
  })

  it("CROSS APPLY and OUTER APPLY read the table to their left", async () => {
    expect(
      await db
        .selectFrom("fs_people")
        .crossJoinLateral(({ fs_people }) => jsonElements(fs_people.tags, { type: "text" }).as("t"))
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
        .leftJoinLateral(
          ({ fs_people }) => jsonElements(fs_people.tags, { type: "text" }).as("t"),
          ({ t }) => t.value.neq("x"),
        )
        .select("name", "value")
        .orderBy("name")
        .many(),
    ).toEqual([
      { name: "ann", value: "y" },
      { name: "bob", value: null },
    ])
  })

  it.runIf(hasSeries)("a lateral generateSeries() reads the table to its left", async () => {
    expect(
      await db
        .selectFrom("fs_people")
        .crossJoinLateral(({ fs_people }) => generateSeries(1, fs_people.id).as("d", ["n"]))
        .select("name", "n")
        .orderBy("name")
        .orderBy("n")
        .many(),
    ).toEqual([
      { name: "ann", n: 1 },
      { name: "bob", n: 1 },
      { name: "bob", n: 2 },
    ])
  })

  it.skipIf(hasSeries)("generateSeries() is refused before SQL Server 2022", () => {
    expect(() =>
      db
        .selectFrom(generateSeries(1, 3).as("d", ["n"]))
        .select("n")
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("returns JSON elements and entries parsed", async () => {
    const values = async (type: "integer" | "number" | "json", list: unknown[]) =>
      (await db.selectFrom(jsonElements(list, { type }).as("e")).select("value").many()).map(
        (r) => r.value,
      )
    expect(await values("integer", [1, 2])).toEqual([1, 2])
    expect(await values("number", [1.5])).toEqual([1.5])
    expect(await values("json", [1, 'a"b', null, true, { b: [1] }])).toEqual([
      1,
      'a"b',
      null,
      true,
      { b: [1] },
    ])
    expect(
      await db
        .selectFrom(jsonEntries({ a: 1, b: "t" }).as("e"))
        .select("key", "value")
        .orderBy("key")
        .many(),
    ).toEqual([
      { key: "a", value: 1 },
      { key: "b", value: "t" },
    ])
  })

  it("stringSplit()", async () => {
    expect(
      await db
        .selectFrom("fs_people")
        .crossJoinLateral(({ fs_people }) => stringSplit(fs_people.list, ",").as("s"))
        .select("name", "value")
        .orderBy("value")
        .many(),
    ).toEqual([
      { name: "ann", value: "a" },
      { name: "ann", value: "b" },
    ])
  })

  it("takes table hints, query options, a sample and a CTE column list", async () => {
    expect(
      await db
        .selectFrom("fs_people", "p", {
          hints: { mssql: { table: ["NOLOCK"], index: ["fs_people_name"] } },
        })
        .select("name")
        .orderBy("name")
        .option({
          mssql: ["RECOMPILE", "OPTIMIZE FOR UNKNOWN", { maxdop: 1 }, { maxrecursion: 10 }],
        })
        .many(),
    ).toEqual([{ name: "ann" }, { name: "bob" }])
    const sample = () =>
      db
        .tableSample("fs_people", { method: "system", percent: 100, seed: 42 })
        .select("id")
        .orderBy("id")
        .many()
    expect(await sample()).toEqual([{ id: 1 }, { id: 2 }])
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
