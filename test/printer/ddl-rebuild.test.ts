import { describe, expect, it } from "vitest"

import type { DDLNode } from "../../src/ast/ddl-nodes.ts"
import { compileDDL } from "../../src/ddl.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

type Dialect = Parameters<typeof sumak>[0]["dialect"]
const print = (dialect: Dialect, node: DDLNode): string =>
  compileDDL(sumak({ dialect, schema: defineSchema({ tables: {} }) }), node).sql

const from = { type: "table_ref", name: "it's" } as const
const to = { type: "table_ref", name: "__sumak_new_it's" } as const
const rebuild: [DDLNode, string][] = [
  [
    { type: "rebuild_copy", from, to, rowid: false, columns: [{ name: "a" }] },
    `INSERT INTO "__sumak_new_it's" ("a") SELECT "a" FROM "it's"`,
  ],
  [
    { type: "rebuild_sequence", phase: "clear", from, to },
    "DELETE FROM sqlite_sequence WHERE name = '__sumak_new_it''s'",
  ],
  [
    { type: "rebuild_sequence", phase: "copy", from, to },
    "INSERT INTO sqlite_sequence (name, seq) SELECT '__sumak_new_it''s', seq FROM sqlite_sequence WHERE name = 'it''s'",
  ],
  [
    { type: "rebuild_object", kind: "trigger", name: "t", sql: "CREATE TRIGGER t" },
    "CREATE TRIGGER t",
  ],
]

describe("the steps of a table rebuild", () => {
  it.each(rebuild)("%j prints on SQLite and nowhere else", (node, expected) => {
    expect(print(sqliteDialect(), node)).toBe(expected)
    for (const dialect of [pgDialect(), mysqlDialect(), mssqlDialect()]) {
      expect(() => print(dialect, node)).toThrow(UnsupportedDialectFeatureError)
    }
  })
})

describe("dropping keys", () => {
  const drop = (name: string): DDLNode => ({
    type: "alter_table",
    table: { type: "table_ref", name: "t" },
    actions: [{ kind: "drop_constraint", name, foreignKey: true }],
  })
  const primary: DDLNode = {
    type: "alter_table",
    table: { type: "table_ref", name: "t" },
    actions: [{ kind: "drop_primary_key" }],
  }

  it("says FOREIGN KEY on MySQL and MariaDB, CONSTRAINT elsewhere", () => {
    expect(print(mysqlDialect(), drop("fk"))).toBe("ALTER TABLE `t` DROP FOREIGN KEY `fk`")
    expect(print(mssqlDialect(), drop("fk"))).toBe("ALTER TABLE [t] DROP CONSTRAINT [fk]")
    expect(print(pgDialect(), drop("fk"))).toBe('ALTER TABLE "t" DROP CONSTRAINT "fk"')
  })

  it("looks an unnamed primary key up on SQL Server only", () => {
    expect(print(mssqlDialect(), primary)).toBe(
      "DECLARE @sumak_pk nvarchar(max) = (SELECT N'ALTER TABLE [t] DROP CONSTRAINT ' + QUOTENAME(name) FROM sys.key_constraints WHERE parent_object_id = OBJECT_ID(N'[t]') AND type = 'PK'); IF @sumak_pk IS NOT NULL EXEC sp_executesql @sumak_pk",
    )
    for (const dialect of [pgDialect(), mysqlDialect(), sqliteDialect()]) {
      expect(() => print(dialect, primary)).toThrow(UnsupportedDialectFeatureError)
    }
  })
})
