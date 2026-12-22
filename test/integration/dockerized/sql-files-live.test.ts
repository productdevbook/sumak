import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { RowScopeError } from "../../../src/errors.ts"
import { multiTenant } from "../../../src/plugin/factories.ts"
import type { SumakPlugin } from "../../../src/plugin/types.ts"
import { boolean, integer, text } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sqlFile } from "../../../src/sql.ts"
import { SQL_FILE_DIALECTS } from "../../../src/sql/dialects.ts"
import { describeDatabase } from "../../../src/sql/engine.ts"
import type { SqlEngine } from "../../../src/sql/engine.ts"
import { sumak } from "../../../src/sumak.ts"
import { describerFor } from "../../sql/describer.ts"
import type { Describer } from "../../sql/describer.ts"
import { enabled, enginesOf, openEngine } from "./engines.ts"
import type { LiveEngine } from "./engines.ts"

const schema = defineSchema({
  tables: {
    users: {
      id: integer().primaryKey(),
      name: text().notNull(),
      nick: text(),
      active: boolean().notNull(),
      tenantId: integer().notNull().name("tenant_id"),
    },
    orders: {
      id: integer().primaryKey(),
      userId: integer().notNull().name("user_id"),
      total: integer().notNull(),
    },
  },
}).views(({ db }) => ({ user_names: db.selectFrom("users").select("id", "name") }))

const URLS = {
  mysql: `mysql://root:sumak@127.0.0.1:${process.env.LIVE_MYSQL_PORT ?? 3307}?allowPublicKeyRetrieval=true`,
  mariadb: `mysql://root:sumak@127.0.0.1:${process.env.LIVE_MARIADB_PORT ?? 3308}`,
  mssql: `mssql://SA:${encodeURIComponent("SumakTest1!")}@127.0.0.1:${process.env.LIVE_MSSQL_PORT ?? 1434}?encrypt=false&trustServerCertificate=true`,
}

describe.runIf(enabled).each(enginesOf("mysql", "mariadb", "mssql"))("SQL files on %s", (name) => {
  if (name === "pg") throw new Error("PostgreSQL is described by PGlite")
  const mssql = name === "mssql"
  const module = SQL_FILE_DIALECTS.get(mssql ? "mssql" : "mysql")!
  const id = crypto.randomUUID().replaceAll("-", "")
  const options = {
    id,
    url: URLS[name],
    flavor: name === "mariadb" ? ("mariadb" as const) : ("mysql" as const),
  }
  let on: Describer
  let live: LiveEngine

  beforeAll(async () => {
    live = await openEngine(name, "sumak_sql_files")
    on = await describerFor(module, schema, options)
  }, 120_000)
  afterAll(async () => {
    await on?.engine.close()
    await live?.admin(`DROP DATABASE ${describeDatabase(id)}`)
    await live?.close()
  })

  it.each<[string, string[]]>([
    ["SELECT id, name, nick FROM users", ["id", "name", "nick?"]],
    ["SELECT u.name, o.total FROM users u JOIN orders o ON o.user_id = u.id", ["name", "total"]],
    [
      "SELECT u.name, o.total FROM users u LEFT JOIN orders o ON o.user_id = u.id",
      ["name", "total?"],
    ],
    [
      "SELECT u.name, o.total FROM orders o RIGHT JOIN users u ON o.user_id = u.id",
      ["name", "total?"],
    ],
    ["SELECT name, (SELECT total FROM orders WHERE id = -1) AS t FROM users", ["name", "t?"]],
    ["SELECT (SELECT id FROM users WHERE id = -1) AS a", ["a?"]],
    ["SELECT count(*) AS n FROM users", ["n"]],
    ["SELECT sum(total) AS n, max(id) AS m FROM orders", ["n?", "m?"]],
    ["SELECT coalesce(sum(total), 0) AS n FROM orders", ["n"]],
    [
      "SELECT m.total FROM users u LEFT JOIN (SELECT id, total FROM orders) m ON m.id = u.id",
      ["total?"],
    ],
    ["SELECT m.x FROM (SELECT max(id) AS x FROM orders) m", ["x?"]],
    ["SELECT total FROM orders UNION SELECT NULL", ["total?"]],
    ['SELECT nick AS "nick!", name AS "name?" FROM users', ["nick", "name?"]],
  ])("null can be in %s where the server lets it", async (statement, expected) => {
    const columns = await on.columns(statement)
    const sure = columns.filter((column) => !column.endsWith("?"))
    const wrong = sure.filter((column) => !expected.includes(column))
    expect(wrong).toEqual([])
    expect(columns).toEqual(expected)
  })

  it("never calls a column of a rolled up group not null", async () => {
    const statement = mssql
      ? "SELECT user_id, total FROM orders GROUP BY ROLLUP (user_id, total)"
      : "SELECT user_id, total FROM orders GROUP BY user_id, total WITH ROLLUP"
    expect(await on.columns(statement)).toEqual(["user_id?", "total?"])
  })

  it("calls the count of a rolled up group not null, and not its key", async () => {
    const statement = mssql
      ? "SELECT coalesce(nick, '-') AS k, count(*) AS n FROM users GROUP BY ROLLUP (coalesce(nick, '-'))"
      : "SELECT coalesce(nick, '-') AS k, count(*) AS n FROM users GROUP BY k WITH ROLLUP"
    expect(await on.columns(statement)).toEqual(["k?", "n"])
  })

  it("takes the type of a column from the schema and of the rest from the server", async () => {
    const { columns } = await on.describe(
      "SELECT active AS yes, tenant_id, count(*) AS n, max(name) AS m FROM users GROUP BY active, tenant_id",
    )
    expect(columns.map((column) => column.type)).toEqual([
      { table: "users", column: "active" },
      { table: "users", column: "tenantId" },
      { codec: mssql ? "number" : "bigint", array: false },
      { codec: "string", array: false },
    ])
  })

  it("does not take a subquery for the table it is named after", async () => {
    const { columns } = await on.describe(
      "SELECT users.id FROM (SELECT nick AS id FROM users) users",
    )
    expect(columns[0]).toMatchObject({ nullable: true })
    expect(columns[0]!.type).not.toEqual({ table: "users", column: "id" })
  })

  it("asks for the type of a parameter the server does not tell", async () => {
    const statement = mssql ? "SELECT :x AS x" : "SELECT id FROM users WHERE id = :x"
    expect(await on.problem(statement)).toEqual({
      message: `${{ mysql: "MySQL does not", mariadb: "MariaDB does not", mssql: "SQL Server cannot" }[name]} tell the type of :x; declare it: -- @param x type`,
      at: "x",
    })
  })

  it.runIf(mssql)("infers a parameter, also one that is used twice", async () => {
    const { params } = await on.describe(
      "SELECT id FROM users WHERE id >= :low AND name = :name AND id <= :low + 10",
    )
    expect(params).toMatchObject([
      { name: "low", type: { codec: "number" } },
      { name: "name", type: { codec: "string" } },
    ])
  })

  it.each([
    ["SELECT id,\n  nmae\nFROM users", "nmae"],
    ["SELECT id FROM usres", "usres"],
  ])("points at the wrong name in %s", async (statement, at) => {
    const problem = await on.problem(statement)
    expect(problem.at).toBe(at)
    expect(problem.message).toContain(at)
    expect(problem.message).not.toContain(describeDatabase(id))
  })

  it.each<[string, string[]]>([
    ["SELECT id FROM users", ["users"]],
    ["SELECT o.id FROM orders o LEFT JOIN users u ON u.id = o.user_id", ["orders", "users"]],
    ["SELECT id FROM user_names", ["user_names", "users"]],
    ["INSERT INTO orders (id, user_id, total) SELECT id, id, 1 FROM users", ["orders", "users"]],
    ["UPDATE users SET name = 'a' WHERE id = 1", ["users"]],
    ["DELETE FROM orders WHERE id IN (SELECT id FROM users)", ["orders", "users"]],
  ])("knows the tables of %s", async (statement, tables) => {
    expect((await on.describe(statement)).report).toMatchObject({ tables, opaque: false })
  })

  it.runIf(mssql)("knows a table by its own letters, not those of the statement", async () => {
    const { report } = await on.describe("SELECT ID FROM DBO.USERS")
    expect(report).toMatchObject({ tables: ["users"], opaque: false })
  })

  it.runIf(!mssql)("describes a query that locks rows", async () => {
    const { report } = await on.describe("SELECT id FROM users FOR UPDATE")
    expect(report).toMatchObject({ tables: ["users"], opaque: false })
  })

  it("runs nothing while it describes", async () => {
    const count = async () => {
      const table = mssql ? "dbo.orders" : "orders"
      const [row] = await live.admin(`SELECT count(*) AS n FROM ${describeDatabase(id)}.${table}`)
      return Number(row!.n)
    }
    await on.describe("INSERT INTO orders (id, user_id, total) VALUES (1, 1, 1)")
    expect(await count()).toBe(0)
  })

  it("is one database for a schema, made once", async () => {
    const again: SqlEngine[] = (
      await Promise.all([1, 2].map(() => describerFor(module, schema, options)))
    ).map((describer) => describer.engine)
    await Promise.all(again.map((engine) => engine.close()))
    expect(await on.columns("SELECT id FROM users")).toEqual(["id"])
  })

  it.runIf(name === "mariadb")("describes RETURNING", async () => {
    const statement = "INSERT INTO orders (id, user_id, total) VALUES (1, 1, 1) RETURNING id, total"
    const { columns, report } = await on.describe(statement)
    expect(columns.map((column) => column.name)).toEqual(["id", "total"])
    expect(report.tables).toEqual(["orders"])
    expect(
      await on.columns(
        "-- @param id users.id\nDELETE FROM users WHERE id = :id RETURNING name, nick, upper(name) AS loud",
      ),
    ).toEqual(["name", "nick?", "loud?"])
    expect((await on.problem("DELETE FROM users RETURNING nmae")).at).toBe("nmae")
  })

  it.runIf(mssql)("describes OUTPUT", async () => {
    const { columns, report } = await on.describe(
      "UPDATE orders SET total = 2 OUTPUT inserted.id, inserted.total AS now WHERE id = 1",
    )
    expect(columns.map((column) => column.name)).toEqual(["id", "now"])
    expect(report.tables).toEqual(["orders"])
  })

  it("runs the file on the server, and not past a plugin that filters its table", async () => {
    await live.admin("DROP TABLE IF EXISTS users")
    await live.admin(
      `CREATE TABLE users (id INT PRIMARY KEY, name VARCHAR(20) NOT NULL, nick VARCHAR(20),
        active ${mssql ? "BIT" : "BOOLEAN"} NOT NULL, tenant_id INT NOT NULL)`,
    )
    await live.admin("INSERT INTO users VALUES (1, 'Ann', NULL, 1, 1), (2, 'Bo', 'b', 0, 1)")
    const source = await on.source(
      "-- @param active users.active\n-- @param n number\n" +
        "SELECT id, name, active, nick FROM users WHERE id >= :n AND active = :active AND id <= :n + 1",
    )
    const query = sqlFile<{ active: boolean; n: number }, Record<string, unknown>>(source)
    const connect = (...plugins: SumakPlugin[]) =>
      sumak({ dialect: live.dialect, schema, driver: live.driver, plugins })
    expect(await query(connect(), { active: true, n: 1 }).many()).toEqual([
      { id: 1, name: "Ann", active: true, nick: null },
    ])
    const tenant = multiTenant({ tables: ["users"], column: "tenantId", tenantId: 1 })
    expect(() => query(connect(tenant), { active: true, n: 1 })).toThrow(RowScopeError)
  })
})
