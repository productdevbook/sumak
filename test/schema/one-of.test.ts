import { describe, expect, expectTypeOf, it } from "vitest"

import { generateDDL } from "../../src/builder/ddl/db.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidSchemaError } from "../../src/errors.ts"
import { char, enumType, integer, serial, text, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import type { InferInsertModel, InferSelectModel } from "../../src/schema/types.ts"
import { sumak } from "../../src/sumak.ts"

const ddl = (dialect: Parameters<typeof sumak>[0]["dialect"], schema: unknown): string[] =>
  generateDDL(sumak({ dialect, schema: schema as never })).map((q) => q.sql)

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    orders: {
      id: serial().primaryKey(),
      orderStatus: text().oneOf(["draft", "paid"]).notNull(),
      shipKind: varchar(10).oneOf(["air", "sea"]),
      sizeCode: char(2).oneOf(["xs", "xl"]).defaultTo("xs"),
    },
  },
})

describe("oneOf", () => {
  it("narrows the TypeScript type", () => {
    type Select = InferSelectModel<typeof schema.tables.orders>
    type Insert = InferInsertModel<typeof schema.tables.orders>
    expectTypeOf<Select["orderStatus"]>().toEqualTypeOf<"draft" | "paid">()
    expectTypeOf<Select["shipKind"]>().toEqualTypeOf<"air" | "sea" | null>()
    expectTypeOf<{ orderStatus: "paid" }>().toExtend<Insert>()
    expectTypeOf<{ orderStatus: "paid"; sizeCode: "xl" }>().toExtend<Insert>()
    expectTypeOf<{ orderStatus: "gone" }>().not.toExtend<Insert>()
    expectTypeOf<{ orderStatus: "paid"; sizeCode: "zz" }>().not.toExtend<Insert>()
  })

  it("a query takes only the listed values", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    db.insertInto("orders").values({ orderStatus: "paid" }).toSQL()
    // @ts-expect-error not a listed value
    db.insertInto("orders").values({ orderStatus: "gone" })
    db.selectFrom("orders")
      .select("id")
      .where(({ orders }) => orders.orderStatus.eq("draft"))
      .toSQL()
  })

  it("prints a named CHECK on PostgreSQL, SQLite and SQL Server", () => {
    expect(ddl(pgDialect(), schema)).toEqual([
      'CREATE TABLE "orders" ("id" serial PRIMARY KEY NOT NULL, "order_status" text NOT NULL CONSTRAINT "orders_order_status_check" CHECK (("order_status" IN (\'draft\', \'paid\'))), "ship_kind" varchar(10) CONSTRAINT "orders_ship_kind_check" CHECK (("ship_kind" IN (\'air\', \'sea\'))), "size_code" char(2) DEFAULT \'xs\' CONSTRAINT "orders_size_code_check" CHECK (("size_code" IN (\'xs\', \'xl\'))))',
    ])
  })

  it("prints ENUM on MySQL", () => {
    expect(ddl(mysqlDialect(), schema)).toEqual([
      "CREATE TABLE `orders` (`id` int PRIMARY KEY AUTO_INCREMENT NOT NULL, `order_status` enum('draft','paid') NOT NULL, `ship_kind` enum('air','sea'), `size_code` enum('xs','xl') DEFAULT 'xs')",
    ])
  })

  it("keeps a value with a quote, a backslash or a percent sign intact", () => {
    const s = defineSchema({
      tables: { t: { v: text().oneOf(["it's", "a\\b", "50%", "_x"]) } },
    })
    expect(ddl(pgDialect(), s)[0]).toContain(`IN ('it''s', 'a\\b', '50%', '_x')`)
    expect(ddl(sqliteDialect(), s)[0]).toContain(`IN ('it''s', 'a\\b', '50%', '_x')`)
    expect(ddl(mssqlDialect(), s)[0]).toContain(`IN (N'it''s', N'a\\b', N'50%', N'_x')`)
    expect(ddl(mysqlDialect(), s)[0]).toContain("enum('it''s','a\\\\b','50%','_x')")
  })

  it("refuses an empty list, a duplicate and a value with a NUL", () => {
    expect(() => text().oneOf([] as never)).toThrow(InvalidSchemaError)
    expect(() => text().oneOf(["a", "a"])).toThrow(InvalidSchemaError)
    expect(() => text().oneOf(["a\0b"])).toThrow(InvalidSchemaError)
  })

  it("refuses a column that is not text, or already has a check", () => {
    expect(() => (integer() as never as ReturnType<typeof text>).oneOf(["a"])).toThrow(
      InvalidSchemaError,
    )
    expect(() => text().oneOf(["a"]).oneOf(["b"])).toThrow(InvalidSchemaError)
    expect(() => text().check("length(x) > 0").oneOf(["a"])).toThrow(InvalidSchemaError)
    expect(() => text().oneOf(["a"]).check("length(x) > 0")).toThrow(InvalidSchemaError)
  })

  it("enumType is an alias of text().oneOf()", () => {
    const s = defineSchema({ tables: { t: { s: enumType("a", "b").notNull() } } })
    expect(ddl(pgDialect(), s)).toEqual([
      'CREATE TABLE "t" ("s" text NOT NULL CONSTRAINT "t_s_check" CHECK (("s" IN (\'a\', \'b\'))))',
    ])
    expect(ddl(mysqlDialect(), s)).toEqual(["CREATE TABLE `t` (`s` enum('a','b') NOT NULL)"])
  })
})

describe("namedEnum off PostgreSQL", () => {
  const mood = namedEnum("mood", ["happy", "it's"])
  const s = defineSchema({
    tables: { people: { id: serial().primaryKey(), feeling: mood.column().notNull() } },
    enums: [mood],
  })

  it("stays the PostgreSQL type", () => {
    expect(ddl(pgDialect(), s)).toEqual([
      `CREATE TYPE "mood" AS ENUM ('happy', 'it''s')`,
      'CREATE TABLE "people" ("id" serial PRIMARY KEY NOT NULL, "feeling" mood NOT NULL)',
    ])
  })

  it("prints the oneOf form on the other dialects, with no type created", () => {
    expect(ddl(mysqlDialect(), s)).toEqual([
      "CREATE TABLE `people` (`id` int PRIMARY KEY AUTO_INCREMENT NOT NULL, `feeling` enum('happy','it''s') NOT NULL)",
    ])
    expect(ddl(sqliteDialect(), s)).toEqual([
      'CREATE TABLE "people" ("id" integer PRIMARY KEY NOT NULL, "feeling" text NOT NULL CONSTRAINT "people_feeling_check" CHECK (("feeling" IN (\'happy\', \'it\'\'s\'))))',
    ])
    expect(ddl(mssqlDialect(), s)).toEqual([
      "CREATE TABLE [people] ([id] int PRIMARY KEY IDENTITY(1,1) NOT NULL, [feeling] nvarchar(max) NOT NULL CONSTRAINT [people_feeling_check] CHECK (([feeling] IN (N'happy', N'it''s'))))",
    ])
  })
})
