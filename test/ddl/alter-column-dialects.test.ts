import { describe, expect, it } from "vitest"

import type { AlterColumnSet, ColumnDefinitionNode } from "../../src/ast/ddl-nodes.ts"
import { lit } from "../../src/ast/expression.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { DDLPrinter } from "../../src/printer/ddl.ts"
import type { SQLDialect } from "../../src/types.ts"

function alter(
  dialect: SQLDialect,
  set: AlterColumnSet,
  definition?: ColumnDefinitionNode,
): string {
  return new DDLPrinter(dialect).print({
    type: "alter_table",
    table: { type: "table_ref", name: "users" },
    actions: [
      definition
        ? { kind: "alter_column", column: "age", set, definition }
        : { kind: "alter_column", column: "age", set },
    ],
  }).sql
}

const def: ColumnDefinitionNode = {
  type: "column_definition",
  name: "age",
  dataType: "bigint",
  notNull: true,
  defaultTo: lit(0),
  comment: "years",
  primaryKey: true,
  unique: true,
  references: { table: "other", column: "id" },
  check: lit(true),
}

const setDefault: AlterColumnSet = { type: "set_default", value: lit(0) }
const using = lit(1)

describe("ALTER COLUMN per dialect", () => {
  describe("pg", () => {
    it("set_not_null", () => {
      expect(alter("pg", { type: "set_not_null" })).toBe(
        'ALTER TABLE "users" ALTER COLUMN "age" SET NOT NULL',
      )
    })
    it("drop_not_null", () => {
      expect(alter("pg", { type: "drop_not_null" })).toBe(
        'ALTER TABLE "users" ALTER COLUMN "age" DROP NOT NULL',
      )
    })
    it("set_default", () => {
      expect(alter("pg", setDefault)).toBe('ALTER TABLE "users" ALTER COLUMN "age" SET DEFAULT 0')
    })
    it("drop_default", () => {
      expect(alter("pg", { type: "drop_default" })).toBe(
        'ALTER TABLE "users" ALTER COLUMN "age" DROP DEFAULT',
      )
    })
    it("set_data_type with USING", () => {
      expect(alter("pg", { type: "set_data_type", dataType: "bigint", using })).toBe(
        'ALTER TABLE "users" ALTER COLUMN "age" SET DATA TYPE bigint USING 1',
      )
    })
  })

  describe("mysql", () => {
    it("set_default", () => {
      expect(alter("mysql", setDefault)).toBe(
        "ALTER TABLE `users` ALTER COLUMN `age` SET DEFAULT 0",
      )
    })
    it("drop_default", () => {
      expect(alter("mysql", { type: "drop_default" })).toBe(
        "ALTER TABLE `users` ALTER COLUMN `age` DROP DEFAULT",
      )
    })
    it("set_not_null prints MODIFY COLUMN with the full definition, minus key and constraint clauses", () => {
      expect(alter("mysql", { type: "set_not_null" }, def)).toBe(
        "ALTER TABLE `users` MODIFY COLUMN `age` bigint NOT NULL DEFAULT 0 COMMENT 'years'",
      )
    })
    it("drop_not_null prints MODIFY COLUMN without NOT NULL", () => {
      expect(alter("mysql", { type: "drop_not_null" }, def)).toBe(
        "ALTER TABLE `users` MODIFY COLUMN `age` bigint DEFAULT 0 COMMENT 'years'",
      )
    })
    it("set_data_type prints MODIFY COLUMN with the new type", () => {
      expect(alter("mysql", { type: "set_data_type", dataType: "int", notNull: false }, def)).toBe(
        "ALTER TABLE `users` MODIFY COLUMN `age` int DEFAULT 0 COMMENT 'years'",
      )
    })
    it.each<AlterColumnSet>([
      { type: "set_not_null" },
      { type: "drop_not_null" },
      { type: "set_data_type", dataType: "bigint" },
    ])("$type without a definition throws, naming MODIFY COLUMN", (set) => {
      expect(() => alter("mysql", set)).toThrow(UnsupportedDialectFeatureError)
      expect(() => alter("mysql", set)).toThrow(/MODIFY COLUMN/)
    })
    it("collapses several actions on one column into a single MODIFY", () => {
      const sql = new DDLPrinter("mysql").print({
        type: "alter_table",
        table: { type: "table_ref", name: "users" },
        actions: [
          {
            kind: "alter_column",
            column: "age",
            set: { type: "set_data_type", dataType: "int" },
            definition: def,
          },
          { kind: "alter_column", column: "age", set: { type: "drop_not_null" }, definition: def },
          {
            kind: "alter_column",
            column: "name",
            set: { type: "set_not_null" },
            definition: { ...def, name: "name", dataType: "text" },
          },
          { kind: "alter_column", column: "age", set: { type: "drop_default" }, definition: def },
        ],
      }).sql
      expect(sql).toBe(
        "ALTER TABLE `users` MODIFY COLUMN `age` int COMMENT 'years', MODIFY COLUMN `name` text NOT NULL DEFAULT (0) COMMENT 'years'",
      )
    })
  })

  describe("mssql", () => {
    it("set_data_type drops USING and restates nullability", () => {
      expect(
        alter("mssql", { type: "set_data_type", dataType: "bigint", using, notNull: true }),
      ).toBe("ALTER TABLE [users] ALTER COLUMN [age] bigint NOT NULL")
      expect(alter("mssql", { type: "set_data_type", dataType: "bigint", notNull: false })).toBe(
        "ALTER TABLE [users] ALTER COLUMN [age] bigint NULL",
      )
    })
    it("set_data_type without notNull throws instead of making the column nullable", () => {
      expect(() => alter("mssql", { type: "set_data_type", dataType: "bigint" })).toThrow(
        /reset the column to nullable/,
      )
    })
    it("set_default drops the existing default constraint, then adds an unnamed one", () => {
      expect(alter("mssql", setDefault)).toBe(
        "DECLARE @sumak_drop_default_0 nvarchar(max) = (SELECT N'ALTER TABLE ' + QUOTENAME(OBJECT_SCHEMA_NAME(dc.parent_object_id)) + N'.' + QUOTENAME(OBJECT_NAME(dc.parent_object_id)) + N' DROP CONSTRAINT ' + QUOTENAME(dc.name) FROM sys.default_constraints AS dc JOIN sys.columns AS c ON c.object_id = dc.parent_object_id AND c.column_id = dc.parent_column_id WHERE dc.parent_object_id = OBJECT_ID(N'[users]') AND c.name = N'age'); IF @sumak_drop_default_0 IS NOT NULL EXEC sp_executesql @sumak_drop_default_0; ALTER TABLE [users] ADD DEFAULT 0 FOR [age]",
      )
    })
    it("set_data_type without notNull falls back to the definition", () => {
      expect(alter("mssql", { type: "set_data_type", dataType: "int" }, def)).toBe(
        "ALTER TABLE [users] ALTER COLUMN [age] int NOT NULL",
      )
    })
    it("set_not_null restates the type from the definition", () => {
      expect(alter("mssql", { type: "set_not_null" }, def)).toBe(
        "ALTER TABLE [users] ALTER COLUMN [age] bigint NOT NULL",
      )
    })
    it("drop_not_null restates the type from the definition", () => {
      expect(alter("mssql", { type: "drop_not_null" }, def)).toBe(
        "ALTER TABLE [users] ALTER COLUMN [age] bigint NULL",
      )
    })
    it.each<AlterColumnSet>([{ type: "set_not_null" }, { type: "drop_not_null" }])(
      "$type without a definition throws, asking for the type",
      (set) => {
        expect(() => alter("mssql", set)).toThrow(UnsupportedDialectFeatureError)
        expect(() => alter("mssql", set)).toThrow(/type restated/)
      },
    )
    it("drop_default looks the constraint up in sys.default_constraints and drops it dynamically", () => {
      expect(alter("mssql", { type: "drop_default" })).toBe(
        "DECLARE @sumak_drop_default_0 nvarchar(max) = (SELECT N'ALTER TABLE ' + QUOTENAME(OBJECT_SCHEMA_NAME(dc.parent_object_id)) + N'.' + QUOTENAME(OBJECT_NAME(dc.parent_object_id)) + N' DROP CONSTRAINT ' + QUOTENAME(dc.name) FROM sys.default_constraints AS dc JOIN sys.columns AS c ON c.object_id = dc.parent_object_id AND c.column_id = dc.parent_column_id WHERE dc.parent_object_id = OBJECT_ID(N'[users]') AND c.name = N'age'); IF @sumak_drop_default_0 IS NOT NULL EXEC sp_executesql @sumak_drop_default_0",
      )
    })
    it("drop_default binds table and column as escaped literals", () => {
      const sql = new DDLPrinter("mssql").print({
        type: "alter_table",
        table: { type: "table_ref", name: "u'sers", schema: "s]x" },
        actions: [
          { kind: "alter_column", column: "a'; DROP TABLE t; --", set: { type: "drop_default" } },
          { kind: "alter_column", column: "b", set: { type: "drop_default" } },
        ],
      }).sql
      expect(sql).toContain("OBJECT_ID(N'[s]]x].[u''sers]')")
      expect(sql).toContain("c.name = N'a''; DROP TABLE t; --'")
      expect(sql).toContain("@sumak_drop_default_1")
    })
  })

  describe("sqlite", () => {
    it.each<AlterColumnSet>([
      { type: "set_not_null" },
      { type: "drop_not_null" },
      setDefault,
      { type: "drop_default" },
      { type: "set_data_type", dataType: "bigint" },
    ])("$type throws", (set) => {
      expect(() => alter("sqlite", set)).toThrow(UnsupportedDialectFeatureError)
      expect(() => alter("sqlite", set)).toThrow("ALTER COLUMN is not supported in sqlite")
    })
  })
})

describe("Multi-action ALTER TABLE emits one comma-joined statement on pg/mysql", () => {
  const node = {
    type: "alter_table" as const,
    table: { type: "table_ref" as const, name: "users" },
    actions: [
      {
        kind: "add_column" as const,
        column: { type: "column_definition" as const, name: "a", dataType: "INTEGER" },
      },
      {
        kind: "add_column" as const,
        column: { type: "column_definition" as const, name: "b", dataType: "INTEGER" },
      },
    ],
  }

  it("PG: single ALTER TABLE with comma-joined actions (atomic)", () => {
    const r = new DDLPrinter("pg").print(node)
    expect(r.sql).toBe('ALTER TABLE "users" ADD COLUMN "a" INTEGER, ADD COLUMN "b" INTEGER')
    // No "; " glue between statements.
    expect((r.sql.match(/ALTER TABLE/g) ?? []).length).toBe(1)
  })

  it("MySQL: same comma form", () => {
    const r = new DDLPrinter("mysql").print(node)
    expect(r.sql).toBe("ALTER TABLE `users` ADD COLUMN `a` INTEGER, ADD COLUMN `b` INTEGER")
    expect((r.sql.match(/ALTER TABLE/g) ?? []).length).toBe(1)
  })

  it("SQLite: still splits into separate statements (no multi-action support)", () => {
    const r = new DDLPrinter("sqlite").print(node)
    expect((r.sql.match(/ALTER TABLE/g) ?? []).length).toBe(2)
    expect(r.sql).toContain("; ")
  })
})

describe("MSSQL uses sp_rename for rename_column / rename_table", () => {
  it("rename_column → EXEC sp_rename 'tbl.from', 'to', 'COLUMN'", () => {
    const node = {
      type: "alter_table" as const,
      table: { type: "table_ref" as const, name: "users" },
      actions: [{ kind: "rename_column" as const, from: "email", to: "email_addr" }],
    }
    const r = new DDLPrinter("mssql").print(node)
    expect(r.sql).toContain("EXEC sp_rename N'users.email', N'email_addr', N'COLUMN'")
    expect(r.sql).not.toContain("RENAME COLUMN")
  })

  it("rename_table → EXEC sp_rename 'tbl', 'new'", () => {
    const node = {
      type: "alter_table" as const,
      table: { type: "table_ref" as const, name: "users" },
      actions: [{ kind: "rename_table" as const, to: "members" }],
    }
    const r = new DDLPrinter("mssql").print(node)
    expect(r.sql).toContain("EXEC sp_rename N'users', N'members'")
    expect(r.sql).not.toContain("RENAME TO")
  })

  it("PG/MySQL/SQLite still emit ALTER TABLE ... RENAME (native)", () => {
    const node = {
      type: "alter_table" as const,
      table: { type: "table_ref" as const, name: "users" },
      actions: [{ kind: "rename_column" as const, from: "a", to: "b" }],
    }
    for (const d of ["pg", "mysql", "sqlite"] as const) {
      const r = new DDLPrinter(d).print(node)
      expect(r.sql).toContain("RENAME COLUMN")
    }
  })

  it("single-quote in table/column names is escaped inside sp_rename", () => {
    const node = {
      type: "alter_table" as const,
      table: { type: "table_ref" as const, name: "users" },
      actions: [{ kind: "rename_column" as const, from: "a'b", to: "c'd" }],
    }
    const r = new DDLPrinter("mssql").print(node)
    // Doubled single quotes inside the sp_rename string literals.
    expect(r.sql).toContain("N'users.a''b'")
    expect(r.sql).toContain("N'c''d'")
  })
})
