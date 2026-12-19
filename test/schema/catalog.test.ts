import { describe, expect, it } from "vitest"

import { generateDDL } from "../../src/builder/ddl/db.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidSchemaError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import { multiTenant } from "../../src/plugin/factories.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

const users = { id: serial().primaryKey(), fullName: text() }
const items = defineTable(
  "items",
  { id: serial().primaryKey(), tenantId: integer().notNull(), orderId: integer() },
  { catalog: "Other" },
)

const schema = defineSchema({ casing: "snake_case", tables: { users, items } })
const qualified = defineSchema({
  casing: "snake_case",
  tables: {
    users,
    "dbo.items": defineTable(
      "dbo.items",
      { id: serial().primaryKey(), tenantId: integer().notNull(), orderId: integer() },
      { catalog: "Other" },
    ),
  },
})

const mssql = sumak({ dialect: mssqlDialect(), schema })
const mysql = sumak({ dialect: mysqlDialect(), schema })

describe("table option catalog", () => {
  it("prints the three-part name on SQL Server, the schema defaulting to dbo", () => {
    expect(mssql.selectFrom("items").select("id", "orderId").toSQL().sql).toBe(
      "SELECT [id], [order_id] AS [orderId] FROM [Other].[dbo].[items]",
    )
  })

  it("prints the schema of a qualified key between the catalog and the table", () => {
    const db = sumak({ dialect: mssqlDialect(), schema: qualified })
    expect(db.selectFrom("dbo.items").select("id").toSQL().sql).toBe(
      "SELECT [id] FROM [Other].[dbo].[items]",
    )
  })

  it("prints database.table on MySQL", () => {
    expect(mysql.selectFrom("items").select("id", "orderId").toSQL().sql).toBe(
      "SELECT `id`, `order_id` AS `orderId` FROM `Other`.`items`",
    )
  })

  it("prints it in a join, an insert, an update and a delete", () => {
    const joinedMssql = mssql
      .selectFrom("users")
      .innerJoin("items", ({ users, items }) => items.orderId.eq(users.id))
      .select("fullName")
      .toSQL().sql
    const joinedMysql = mysql
      .selectFrom("users")
      .innerJoin("items", ({ users, items }) => items.orderId.eq(users.id))
      .select("fullName")
      .toSQL().sql
    expect(joinedMssql).toBe(
      "SELECT [full_name] AS [fullName] FROM [users] INNER JOIN [Other].[dbo].[items] ON ([items].[order_id] = [users].[id])",
    )
    expect(joinedMysql).toBe(
      "SELECT `full_name` AS `fullName` FROM `users` INNER JOIN `Other`.`items` ON (`items`.`order_id` = `users`.`id`)",
    )
    expect(mssql.insertInto("items").values({ tenantId: 1 }).toSQL().sql).toBe(
      "INSERT INTO [Other].[dbo].[items] ([tenant_id]) VALUES (@p0)",
    )
    expect(
      mysql
        .update("items")
        .set({ orderId: 2 })
        .where(({ items }) => items.id.eq(1))
        .toSQL().sql,
    ).toBe("UPDATE `Other`.`items` SET `order_id` = ? WHERE (`id` = ?)")
    expect(
      mssql
        .deleteFrom("items")
        .where(({ items }) => items.id.eq(1))
        .toSQL().sql,
    ).toBe("DELETE FROM [Other].[dbo].[items] WHERE ([id] = @p0)")
  })

  it("prints it inside a subquery", () => {
    const sub = mssql
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.id.in(mssql.selectFrom("items").select("id")))
      .toSQL().sql
    expect(sub).toContain("IN (SELECT [id] FROM [Other].[dbo].[items])")
  })

  it("prints it in a CTE body, but not a CTE that has the table's name", () => {
    const body = mssql
      .selectFrom("users")
      .with("recent", mssql.selectFrom("items").select("id"))
      .innerJoin("recent", ({ recent, users }) => recent.id.eq(users.id))
      .select("fullName")
      .toSQL().sql
    expect(body).toContain("AS (SELECT [id] FROM [Other].[dbo].[items])")
    const shadowed = mssql
      .selectFrom("items")
      .with("items", mssql.selectFrom("users").select("id"))
      .select("id")
      .toSQL().sql
    expect(shadowed).toBe("WITH [items] AS (SELECT [id] FROM [users]) SELECT [id] FROM [items]")
  })

  it.each([
    ["pg", pgDialect()],
    ["sqlite", sqliteDialect()],
  ] as const)("%s refuses a catalog", (name, dialect) => {
    const db = sumak({ dialect, schema })
    const run = () => db.selectFrom("items").select("id").toSQL()
    expect(run).toThrow(UnsupportedDialectFeatureError)
    expect(run).toThrow(`a table in another database (catalog) is not supported in ${name}`)
  })

  it("MySQL refuses a catalog together with a schema-qualified key", () => {
    expect(() => sumak({ dialect: mysqlDialect(), schema: qualified })).toThrow(InvalidSchemaError)
    expect(() => sumak({ dialect: mysqlDialect(), schema: qualified })).toThrow(
      'table "dbo.items" has a catalog and a schema-qualified key',
    )
  })

  it("needs a non-empty database name", () => {
    for (const catalog of ["", "a\0b"]) {
      expect(() =>
        defineSchema({ tables: { t: defineTable("t", { id: serial() }, { catalog }) } }),
      ).toThrow('the catalog of table "t" must be a non-empty database name')
    }
  })

  it("a namespace of a catalog table is not listed in schemas", () => {
    expect(() =>
      defineSchema({
        tables: { "dbo.items": defineTable("dbo.items", { id: serial() }, { catalog: "Other" }) },
      }),
    ).not.toThrow()
  })

  it("nothing references a table in another database", () => {
    expect(() =>
      defineSchema({
        tables: {
          items,
          lines: { id: serial().primaryKey(), itemId: integer().references("items", "id") },
        } as never,
      }),
    ).toThrow(
      'column "lines.itemId" references table "items", which is in another database (catalog "Other"); a foreign key cannot cross databases',
    )
    expect(() =>
      defineSchema({
        tables: {
          items,
          lines: defineTable(
            "lines",
            { id: serial().primaryKey(), itemId: integer() },
            {
              constraints: {
                foreignKeys: [
                  { columns: ["itemId"], references: { table: "items", columns: ["id"] } },
                ],
              },
            },
          ),
        } as never,
      }),
    ).toThrow("which is in another database")
  })
})

describe("a table with a catalog is outside the migration", () => {
  it("is never created", () => {
    const steps = diffSchemas({}, schema, { dialect: "mssql" })
    expect(steps.map((s) => s.type)).toEqual(["create_table"])
    expect(JSON.stringify(steps)).not.toContain("items")
  })

  it("is never dropped or compared", () => {
    const without = defineSchema({ casing: "snake_case", tables: { users } })
    expect(diffSchemas(schema, without, { dialect: "mssql" })).toEqual([])
    expect(diffSchemas(without, schema, { dialect: "mssql" })).toEqual([])
  })

  it("does not stop a plain table with the same database name", () => {
    const plain = defineSchema({
      tables: { items: { id: serial().primaryKey() } },
    })
    const both = defineSchema({
      tables: {
        items: { id: serial().primaryKey() },
        "dbo.items": defineTable("dbo.items", { id: serial() }, { catalog: "Other" }),
      },
      schemas: [],
    })
    expect(diffSchemas(plain, both, { dialect: "mssql" })).toEqual([])
    expect(diffSchemas({}, both, { dialect: "mssql" }).map((s) => s.type)).toEqual(["create_table"])
  })

  it("is left out of generateDDL", () => {
    const sql = generateDDL(mssql).map((q) => q.sql)
    expect(sql).toHaveLength(1)
    expect(sql[0]).toContain("[users]")
  })

  it("is filtered by multiTenant under its schema key, on SQL Server and MySQL", () => {
    const build = <D extends ReturnType<typeof mssqlDialect> | ReturnType<typeof mysqlDialect>>(
      dialect: D,
    ) =>
      sumak({
        dialect,
        schema,
        plugins: [multiTenant({ tables: ["items"], tenantId: () => 7 })],
      })
    const ms = build(mssqlDialect())
    const my = build(mysqlDialect())

    expect(ms.selectFrom("items").select("id").toSQL()).toEqual({
      sql: "SELECT [id] FROM [Other].[dbo].[items] WHERE ([tenant_id] = @p0)",
      params: [7],
    })
    expect(my.selectFrom("items").select("id").toSQL()).toEqual({
      sql: "SELECT `id` FROM `Other`.`items` WHERE (`tenant_id` = ?)",
      params: [7],
    })

    expect(
      ms
        .selectFrom("users")
        .innerJoin("items", ({ users, items }) => items.orderId.eq(users.id))
        .select("fullName")
        .toSQL(),
    ).toEqual({
      sql: "SELECT [full_name] AS [fullName] FROM [users] INNER JOIN [Other].[dbo].[items] ON (([items].[order_id] = [users].[id]) AND ([items].[tenant_id] = @p0))",
      params: [7],
    })
    expect(
      my
        .selectFrom("users")
        .innerJoin("items", ({ users, items }) => items.orderId.eq(users.id))
        .select("fullName")
        .toSQL(),
    ).toEqual({
      sql: "SELECT `full_name` AS `fullName` FROM `users` INNER JOIN `Other`.`items` ON ((`items`.`order_id` = `users`.`id`) AND (`items`.`tenant_id` = ?))",
      params: [7],
    })

    for (const [db, quote] of [
      [ms, (n: string) => `[${n}]`],
      [my, (n: string) => "`" + n + "`"],
    ] as const) {
      const update = db
        .update("items")
        .set({ orderId: 2 })
        .where(({ items }) => items.id.eq(1))
        .toSQL()
      expect(update.sql).toContain(quote("tenant_id"))
      expect(update.sql).toContain(quote("Other"))
      expect(update.params).toEqual([2, 1, 7])
      const del = db
        .deleteFrom("items")
        .where(({ items }) => items.id.eq(1))
        .toSQL()
      expect(del.sql).toContain(quote("tenant_id"))
      expect(del.sql).toContain(quote("Other"))
      expect(del.params).toEqual([1, 7])
    }
    expect(
      ms
        .update("items")
        .set({ orderId: 2 })
        .where(({ items }) => items.id.eq(1))
        .toSQL().sql,
    ).toBe(
      "UPDATE [Other].[dbo].[items] SET [order_id] = @p0 WHERE (([id] = @p1) AND ([tenant_id] = @p2))",
    )
    expect(
      my
        .deleteFrom("items")
        .where(({ items }) => items.id.eq(1))
        .toSQL().sql,
    ).toBe("DELETE FROM `Other`.`items` WHERE ((`id` = ?) AND (`tenant_id` = ?))")
  })
})
