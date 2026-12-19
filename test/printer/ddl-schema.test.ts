import { describe, expect, it } from "vitest"

import type { DDLNode } from "../../src/ast/ddl-nodes.ts"
import { DDLPrinter } from "../../src/printer/ddl.ts"
import type { SQLDialect } from "../../src/types.ts"

const print = (dialect: SQLDialect, node: DDLNode): string =>
  new DDLPrinter(dialect).print(node).sql

const table = { type: "table_ref", name: "invoices", schema: "billing" } as const

const createTable: DDLNode = {
  type: "create_table",
  table,
  columns: [
    { type: "column_definition", name: "id", dataType: "integer", primaryKey: true },
    {
      type: "column_definition",
      name: "prev",
      dataType: "integer",
      references: { table: "invoices", schema: "billing", column: "id" },
    },
    {
      type: "column_definition",
      name: "customer_id",
      dataType: "integer",
      references: { table: "customers", column: "id" },
    },
  ],
  constraints: [
    {
      type: "fk_constraint",
      name: "invoices_prev_fk",
      columns: ["prev"],
      references: { table: "invoices", schema: "billing", columns: ["id"] },
    },
  ],
}

describe("a table in a namespace", () => {
  it("CREATE TABLE and REFERENCES print each part quoted, on PostgreSQL", () => {
    expect(print("pg", createTable)).toBe(
      'CREATE TABLE "billing"."invoices" ("id" integer PRIMARY KEY, "prev" integer REFERENCES "billing"."invoices"("id"), "customer_id" integer REFERENCES "customers"("id"), CONSTRAINT "invoices_prev_fk" FOREIGN KEY ("prev") REFERENCES "billing"."invoices" ("id"))',
    )
  })

  it("CREATE TABLE and REFERENCES on SQL Server", () => {
    expect(print("mssql", createTable)).toBe(
      "CREATE TABLE [billing].[invoices] ([id] integer PRIMARY KEY, [prev] integer CONSTRAINT [invoices_prev_fkey] REFERENCES [billing].[invoices]([id]), [customer_id] integer CONSTRAINT [invoices_customer_id_fkey] REFERENCES [customers]([id]), CONSTRAINT [invoices_prev_fk] FOREIGN KEY ([prev]) REFERENCES [billing].[invoices] ([id]))",
    )
  })

  it("CREATE TABLE and REFERENCES on MySQL and SQLite", () => {
    expect(print("mysql", createTable)).toBe(
      "CREATE TABLE `billing`.`invoices` (`id` integer PRIMARY KEY, `prev` integer, `customer_id` integer, CONSTRAINT `invoices_prev_fkey` FOREIGN KEY (`prev`) REFERENCES `billing`.`invoices` (`id`), CONSTRAINT `invoices_customer_id_fkey` FOREIGN KEY (`customer_id`) REFERENCES `customers` (`id`), CONSTRAINT `invoices_prev_fk` FOREIGN KEY (`prev`) REFERENCES `billing`.`invoices` (`id`))",
    )
    expect(print("sqlite", createTable)).toContain('CREATE TABLE "billing"."invoices"')
    expect(print("sqlite", createTable)).toContain('REFERENCES "billing"."invoices"("id")')
  })

  it("ALTER TABLE adds a foreign key to a qualified target", () => {
    const node: DDLNode = {
      type: "alter_table",
      table,
      actions: [
        {
          kind: "add_constraint",
          constraint: {
            type: "fk_constraint",
            name: "fk",
            columns: ["customer_id"],
            references: { table: "customers", schema: "crm", columns: ["id"] },
          },
        },
      ],
    }
    expect(print("pg", node)).toBe(
      'ALTER TABLE "billing"."invoices" ADD CONSTRAINT "fk" FOREIGN KEY ("customer_id") REFERENCES "crm"."customers" ("id")',
    )
    expect(print("mssql", node)).toBe(
      "ALTER TABLE [billing].[invoices] ADD CONSTRAINT [fk] FOREIGN KEY ([customer_id]) REFERENCES [crm].[customers] ([id])",
    )
  })

  it("DROP TABLE", () => {
    const node: DDLNode = { type: "drop_table", table, ifExists: true }
    expect(print("pg", node)).toBe('DROP TABLE IF EXISTS "billing"."invoices"')
    expect(print("mssql", node)).toBe("DROP TABLE IF EXISTS [billing].[invoices]")
  })

  const index: DDLNode = {
    type: "create_index",
    name: "invoices_no_idx",
    table: "invoices",
    schema: "billing",
    columns: [{ column: "invoice_no" }],
  }

  it("CREATE INDEX names the table with its namespace and the index without", () => {
    expect(print("pg", index)).toBe(
      'CREATE INDEX "invoices_no_idx" ON "billing"."invoices" ("invoice_no")',
    )
    expect(print("mssql", index)).toBe(
      "CREATE INDEX [invoices_no_idx] ON [billing].[invoices] ([invoice_no])",
    )
  })

  it("DROP INDEX is qualified on PostgreSQL and names its table on SQL Server", () => {
    const node: DDLNode = {
      type: "drop_index",
      name: "invoices_no_idx",
      table: "invoices",
      schema: "billing",
      ifExists: true,
    }
    expect(print("pg", node)).toBe('DROP INDEX IF EXISTS "billing"."invoices_no_idx"')
    expect(print("mssql", node)).toBe(
      "DROP INDEX IF EXISTS [invoices_no_idx] ON [billing].[invoices]",
    )
    expect(print("mysql", node)).toBe("DROP INDEX `invoices_no_idx` ON `billing`.`invoices`")
  })

  it("COMMENT ON", () => {
    const node: DDLNode = {
      type: "comment_on",
      target: "column",
      tableName: "invoices",
      schema: "billing",
      columnName: "invoice_no",
      comment: "the number",
    }
    expect(print("pg", node)).toBe(
      'COMMENT ON COLUMN "billing"."invoices"."invoice_no" IS \'the number\'',
    )
    expect(print("mssql", node)).toContain("@level0name = N'billing', @level1type = N'TABLE'")
    const tableNode: DDLNode = { ...node, target: "table" }
    expect(print("pg", tableNode)).toBe('COMMENT ON TABLE "billing"."invoices" IS \'the number\'')
    expect(print("mysql", tableNode)).toBe(
      "ALTER TABLE `billing`.`invoices` COMMENT = 'the number'",
    )
  })

  it("a table without a namespace keeps printing as before", () => {
    const node: DDLNode = {
      type: "comment_on",
      target: "table",
      tableName: "invoices",
      comment: "x",
    }
    expect(print("pg", node)).toBe("COMMENT ON TABLE \"invoices\" IS 'x'")
    expect(print("mssql", node)).toContain("@level0name = N'dbo'")
  })
})

describe("sequences", () => {
  it("CREATE SEQUENCE in a namespace", () => {
    const node: DDLNode = {
      type: "create_sequence",
      name: "invoice_no",
      schema: "billing",
      start: 1000,
    }
    expect(print("pg", node)).toBe('CREATE SEQUENCE "billing"."invoice_no" START WITH 1000')
  })

  it("OWNED BY names the column's table with its namespace", () => {
    const node: DDLNode = {
      type: "alter_sequence",
      name: "invoice_no",
      schema: "billing",
      ownedBy: { table: "invoices", schema: "billing", column: "invoice_no" },
    }
    expect(print("pg", node)).toBe(
      'ALTER SEQUENCE "billing"."invoice_no" OWNED BY "billing"."invoices"."invoice_no"',
    )
  })

  it("CREATE SCHEMA and DROP SCHEMA", () => {
    expect(print("pg", { type: "create_schema", name: "billing" })).toBe('CREATE SCHEMA "billing"')
    expect(print("mssql", { type: "create_schema", name: "billing" })).toBe(
      "CREATE SCHEMA [billing]",
    )
    expect(print("pg", { type: "drop_schema", name: "billing", ifExists: true })).toBe(
      'DROP SCHEMA IF EXISTS "billing"',
    )
  })
})
