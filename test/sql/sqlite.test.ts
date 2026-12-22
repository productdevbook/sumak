import Database from "better-sqlite3"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { RowScopeError } from "../../src/errors.ts"
import { multiTenant } from "../../src/plugin/factories.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { boolean, integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sqlFile } from "../../src/sql.ts"
import { sqliteSqlFiles } from "../../src/sql/sqlite/index.ts"
import { sumak } from "../../src/sumak.ts"
import { describerFor } from "./describer.ts"
import type { Describer } from "./describer.ts"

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
}).views(({ db }) => ({ names: db.selectFrom("users").select("id", "name") }))

let on: Describer
beforeAll(async () => {
  on = await describerFor(sqliteSqlFiles, schema)
})
afterAll(() => on.engine.close())

describe("what SQLite says of a result column", () => {
  it.each<[string, string[]]>([
    ["SELECT id, name, nick FROM users", ["id", "name", "nick?"]],
    ["SELECT * FROM users", ["id", "name", "nick?", "active", "tenant_id"]],
    ["SELECT u.name, o.total FROM users u JOIN orders o ON o.user_id = u.id", ["name", "total"]],
    [
      "SELECT u.name, o.total FROM users u LEFT JOIN orders o ON o.user_id = u.id",
      ["name?", "total?"],
    ],
    [
      "SELECT u.name, o.total FROM orders o RIGHT JOIN users u ON o.user_id = u.id",
      ["name?", "total?"],
    ],
    ["SELECT u.name, o.total FROM users u NATURAL FULL JOIN orders o", ["name?", "total?"]],
    ["-- @column n number\nSELECT count(*) AS n FROM users", ["n"]],
    ["-- @column n number\nSELECT coalesce(sum(total), 0) AS n FROM orders", ["n"]],
    ["-- @column n number\nSELECT sum(total) AS n FROM orders", ["n?"]],
    ["-- @column n number\nSELECT name, max(total) AS n FROM users, orders", ["name?", "n?"]],
    [
      "-- @column n number\nSELECT name, max(total) AS n FROM users, orders GROUP BY name",
      ["name", "n?"],
    ],
    [
      "-- @column t orders.total\nSELECT name, (SELECT total FROM orders WHERE id = -1) AS t FROM users",
      ["name?", "t?"],
    ],
    ["SELECT id FROM (SELECT id, max(name) FROM users)", ["id?"]],
    ["WITH a AS (SELECT id FROM users) SELECT id FROM a", ["id?"]],
    ["-- @column name string\nSELECT name FROM users UNION SELECT nick FROM users", ["name?"]],
    ["-- @column column1 number\nVALUES ((SELECT id FROM users WHERE id = -1))", ["column1?"]],
    ["DELETE FROM users RETURNING id, nick", ["id", "nick?"]],
    ["SELECT name FROM names", ["name?"]],
    ['SELECT nick AS "nick!", name AS "name?" FROM users', ["nick", "name?"]],
  ])("%s", async (statement, columns) => {
    expect(await on.columns(statement)).toEqual(columns)
  })

  it("takes the type of a column from the schema", async () => {
    const { columns } = await on.describe("SELECT active AS yes, tenant_id FROM users")
    expect(columns.map((column) => column.type)).toEqual([
      { table: "users", column: "active" },
      { table: "users", column: "tenantId" },
    ])
  })
})

describe("what a file must declare on SQLite", () => {
  it.each([
    [
      "SELECT id FROM users WHERE id = :id",
      "SQLite does not tell the type of :id; declare it: -- @param id type",
      "id",
    ],
    [
      "SELECT count(*) AS n FROM users",
      "the result column n has no type the database reports; declare it: -- @column n type",
      "n",
    ],
    [
      "-- @param ids number[]\nSELECT id FROM users WHERE id = :ids",
      "only PostgreSQL has arrays",
      "number[]",
    ],
    [
      "SELECT id FROM users UNION ALL SELECT name FROM users",
      "the result column id has no type the database reports; declare it: -- @column id type",
      "id",
    ],
    ["SELECT nmae FROM users", "no such column: nmae", "nmae"],
    ["SELECT id FROM usres", "no such table: usres", "usres"],
    ["SELECT id FRM users", 'near "users": syntax error', "users"],
  ])("%s", async (statement, message, at) => {
    expect(await on.problem(statement)).toEqual({ message, at })
  })

  it.each(["SELECT id FROM users WHERE id = ?", "SELECT id FROM users WHERE id = @id"])(
    "refuses a placeholder of the database: %s",
    async (statement) => {
      expect((await on.problem(statement)).at).toMatch(/^[?@]/)
    },
  )
})

describe("the tables of a SQL file on SQLite", () => {
  it.each<[string, string[]]>([
    ["SELECT id FROM users", ["users"]],
    ["-- @column n number\nSELECT count(*) AS n FROM users", ["users"]],
    ["SELECT id FROM orders WHERE EXISTS (SELECT 1 FROM users)", ["orders", "users"]],
    ["SELECT o.id FROM orders o LEFT JOIN users u ON u.id = o.user_id", ["orders", "users"]],
    ["SELECT name FROM names", ["names", "users"]],
    ["SELECT id FROM USERS", ["users"]],
    ["INSERT INTO orders (user_id, total) SELECT id, 1 FROM users", ["orders", "users"]],
    ["UPDATE users SET name = 'a'", ["users"]],
    ["DELETE FROM orders", ["orders"]],
  ])("%s", async (statement, tables) => {
    expect((await on.describe(statement)).report.tables).toEqual(tables)
  })
})

describe("a SQL file that runs on better-sqlite3", () => {
  const connect = (...plugins: SumakPlugin[]) => {
    const client = new Database(":memory:")
    client.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, nick TEXT,
        active INTEGER NOT NULL, tenant_id INTEGER NOT NULL);
      INSERT INTO users VALUES (1, 'Ann', NULL, 1, 1), (2, 'Bo', 'b', 0, 1), (3, 'Cy', 'c', 1, 2)`)
    return sumak({
      dialect: sqliteDialect(),
      schema,
      driver: betterSqlite3Driver(client),
      plugins,
    })
  }

  it("binds a parameter at each place it is used and reads the columns of the schema", async () => {
    const source = await on.source(
      "-- @param active users.active\n-- @param n number\n" +
        "SELECT id, name, active FROM users WHERE id >= :n AND active = :active AND id <= :n + 1",
    )
    expect(source.sql).toBe(
      "SELECT id, name, active FROM users WHERE id >= ? AND active = ? AND id <= ? + 1",
    )
    const query = sqlFile<
      { active: boolean; n: number },
      { id: number; name: string; active: boolean },
      "sqlite"
    >(source)
    expect(await query(connect(), { active: true, n: 1 }).many()).toEqual([
      { id: 1, name: "Ann", active: true },
    ])
  })

  it.each(["SELECT name FROM users", "SELECT name FROM names", "DELETE FROM users"])(
    "refuses %s when a plugin filters its table",
    async (statement) => {
      const query = sqlFile<Record<never, never>, Record<string, unknown>, "sqlite">(
        await on.source(statement),
      )
      const db = connect(multiTenant({ tables: ["users"], column: "tenantId", tenantId: 1 }))
      expect(() => query(db)).toThrow(RowScopeError)
    },
  )
})
