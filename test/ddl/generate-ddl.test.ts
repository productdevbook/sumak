import { describe, expect, it } from "vitest"

import { sql } from "../../src/builder/sql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { boolean, integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

describe("generateDDL — auto CREATE TABLE from schema", () => {
  it("generates CREATE TABLE for single table", () => {
    const db = sumak({
      dialect: pgDialect(),
      tables: {
        users: {
          id: serial().primaryKey(),
          name: text().notNull(),
          email: text().notNull(),
        },
      },
    })

    const ddl = db.generateDDL()
    expect(ddl).toHaveLength(1)
    expect(ddl[0]!.sql).toContain("CREATE TABLE")
    expect(ddl[0]!.sql).toContain('"users"')
    expect(ddl[0]!.sql).toContain("PRIMARY KEY")
    expect(ddl[0]!.sql).toContain("NOT NULL")
  })

  it("generates for multiple tables", () => {
    const db = sumak({
      dialect: pgDialect(),
      tables: {
        users: {
          id: serial().primaryKey(),
          name: text().notNull(),
        },
        posts: {
          id: serial().primaryKey(),
          title: text().notNull(),
          userId: integer().references("users", "id"),
        },
      },
    })

    const ddl = db.generateDDL()
    expect(ddl).toHaveLength(2)

    const usersSql = ddl.find((d) => d.sql.includes('"users"'))
    const postsSql = ddl.find((d) => d.sql.includes('"posts"'))
    expect(usersSql).toBeDefined()
    expect(postsSql).toBeDefined()
    expect(postsSql!.sql).toContain("REFERENCES")
  })

  it("IF NOT EXISTS option", () => {
    const db = sumak({
      dialect: pgDialect(),
      tables: {
        users: { id: serial().primaryKey() },
      },
    })

    const ddl = db.generateDDL({ ifNotExists: true })
    expect(ddl[0]!.sql).toContain("IF NOT EXISTS")
  })

  it("MySQL dialect", () => {
    const db = sumak({
      dialect: mysqlDialect(),
      tables: {
        users: {
          id: serial().primaryKey(),
          name: text().notNull(),
        },
      },
    })

    const ddl = db.generateDDL()
    expect(ddl[0]!.sql).toContain("`users`")
    expect(ddl[0]!.sql).toContain("`id`")
  })

  it("SQLite dialect", () => {
    const db = sumak({
      dialect: sqliteDialect(),
      tables: {
        users: {
          id: serial().primaryKey(),
          name: text().notNull(),
        },
      },
    })

    const ddl = db.generateDDL()
    expect(ddl[0]!.sql).toContain('"users"')
  })

  it("includes column types", () => {
    const db = sumak({
      dialect: pgDialect(),
      tables: {
        users: {
          id: serial().primaryKey(),
          name: text().notNull(),
          age: integer(),
          active: boolean(),
        },
      },
    })

    const ddl = db.generateDDL()
    const sql = ddl[0]!.sql
    expect(sql).toContain("serial")
    expect(sql).toContain("text")
    expect(sql).toContain("integer")
    expect(sql).toContain("boolean")
  })

  it("handles foreign key references", () => {
    const db = sumak({
      dialect: pgDialect(),
      tables: {
        posts: {
          id: serial().primaryKey(),
          userId: integer().references("users", "id"),
        },
      },
    })

    const ddl = db.generateDDL()
    expect(ddl[0]!.sql).toContain("REFERENCES")
    expect(ddl[0]!.sql).toContain('"users"')
    expect(ddl[0]!.sql).toContain('"id"')
  })

  it("empty tables returns empty array", () => {
    const db = sumak({ dialect: pgDialect(), tables: {} })
    const ddl = db.generateDDL()
    expect(ddl).toHaveLength(0)
  })

  it("keeps composite primary keys, checks and indexes", () => {
    const db = sumak({
      dialect: pgDialect(),
      tables: {
        order_items: defineTable(
          "order_items",
          { orderId: integer().notNull(), sku: text().notNull(), qty: integer().notNull() },
          {
            constraints: {
              primaryKey: ["orderId", "sku"],
              checks: [{ name: "qty_positive", expression: "qty > 0" }],
            },
            indexes: [
              { name: "order_items_sku_idx", columns: ["sku"] },
              { name: "order_items_qty_uniq", columns: ["qty"], unique: true },
            ],
          },
        ),
      },
    })

    expect(db.generateDDL().map((q) => q.sql)).toEqual([
      'CREATE TABLE "order_items" ("orderId" integer NOT NULL, "sku" text NOT NULL, "qty" integer NOT NULL, PRIMARY KEY ("orderId", "sku"), CONSTRAINT "qty_positive" CHECK (qty > 0))',
      'CREATE INDEX "order_items_sku_idx" ON "order_items" ("sku")',
      'CREATE UNIQUE INDEX "order_items_qty_uniq" ON "order_items" ("qty")',
    ])
  })

  it("keeps generated columns and expression defaults", () => {
    const db = sumak({
      dialect: pgDialect(),
      tables: {
        users: defineTable("users", {
          id: serial().primaryKey(),
          a: integer(),
          b: integer(),
          total: integer().generatedAlwaysAs(sql`a + b`, { stored: true }),
          created: timestamp().defaultTo(sql`CURRENT_TIMESTAMP`),
        }),
      },
    })

    expect(db.generateDDL().map((q) => q.sql)).toEqual([
      'CREATE TABLE "users" ("id" serial PRIMARY KEY NOT NULL, "a" integer, "b" integer, "total" integer GENERATED ALWAYS AS (a + b) STORED, "created" timestamp DEFAULT CURRENT_TIMESTAMP)',
    ])
  })

  it("ifNotExists applies to the table and to its indexes", () => {
    const db = sumak({
      dialect: pgDialect(),
      tables: {
        t: defineTable("t", { a: integer() }, { indexes: [{ name: "t_a", columns: ["a"] }] }),
      },
    })

    expect(db.generateDDL({ ifNotExists: true }).map((q) => q.sql)).toEqual([
      'CREATE TABLE IF NOT EXISTS "t" ("a" integer)',
      'CREATE INDEX IF NOT EXISTS "t_a" ON "t" ("a")',
    ])
  })
})
