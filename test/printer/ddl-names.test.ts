import { describe, expect, it } from "vitest"

import { generateDDL } from "../../src/builder/ddl/db.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { integer, serial, timestamp, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    users: defineTable(
      "users",
      {
        id: serial().primaryKey(),
        userName: varchar(50).notNull().name("uname"),
        createdAt: timestamp(),
        orgId: integer(),
      },
      {
        indexes: [{ name: "users_created_idx", columns: ["createdAt", "orgId"], unique: true }],
        constraints: { uniques: [["userName", "orgId"]] },
      },
    ),
    posts: { id: serial().primaryKey(), authorId: integer().references("users", "id") },
  },
})

const ddl = (dialect: ReturnType<typeof pgDialect>) =>
  generateDDL(sumak({ dialect, schema })).map((q) => q.sql)

describe("DDL prints database names", () => {
  it("CREATE TABLE and CREATE INDEX on PostgreSQL", () => {
    const sql = ddl(pgDialect())
    expect(sql).toContain(
      'CREATE TABLE "users" ("id" serial PRIMARY KEY NOT NULL, "uname" varchar(50) NOT NULL, "created_at" timestamp, "org_id" integer, UNIQUE ("uname", "org_id"))',
    )
    expect(sql.join("\n")).toContain('("created_at", "org_id")')
    expect(sql.join("\n")).toContain('"author_id"')
    expect(sql.join("\n")).not.toMatch(/createdAt|orgId|userName|authorId/)
  })

  it.each([
    ["mysql", mysqlDialect(), "`created_at`", "`org_id`"],
    ["sqlite", sqliteDialect(), '"created_at"', '"org_id"'],
    ["mssql", mssqlDialect(), "[created_at]", "[org_id]"],
  ] as const)("%s", (_name, dialect, created, org) => {
    const text = ddl(dialect as never).join("\n")
    expect(text).toContain(created)
    expect(text).toContain(org)
    expect(text).not.toMatch(/createdAt|orgId|userName|authorId/)
  })
})
