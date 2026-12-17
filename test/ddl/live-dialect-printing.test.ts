import { describe, expect, it } from "vitest"

import { DDLPrinter } from "../../src/printer/ddl.ts"

describe("DDL the live schema migration depends on", () => {
  it("adds a column to a SQL Server table without the COLUMN keyword", () => {
    const sql = new DDLPrinter("mssql").print({
      type: "alter_table",
      table: { type: "table_ref", name: "users" },
      actions: [
        {
          kind: "add_column",
          column: { type: "column_definition", name: "nickname", dataType: "varchar(50)" },
        },
      ],
    }).sql
    expect(sql).toBe("ALTER TABLE [users] ADD [nickname] nvarchar(50)")
  })

  it("keeps ADD COLUMN on the other dialects", () => {
    for (const [dialect, quoted] of [
      ["pg", '"users"'],
      ["mysql", "`users`"],
      ["sqlite", '"users"'],
    ] as const) {
      const sql = new DDLPrinter(dialect).print({
        type: "alter_table",
        table: { type: "table_ref", name: "users" },
        actions: [
          {
            kind: "add_column",
            column: { type: "column_definition", name: "nickname", dataType: "varchar(50)" },
          },
        ],
      }).sql
      expect(sql).toContain(`ALTER TABLE ${quoted} ADD COLUMN`)
    }
  })

  it("drops an index on MySQL without IF EXISTS, which MySQL does not parse", () => {
    const node = { type: "drop_index", name: "idx", table: "users", ifExists: true } as const
    expect(new DDLPrinter("mysql").print(node).sql).toBe("DROP INDEX `idx` ON `users`")
    expect(new DDLPrinter("mssql").print(node).sql).toBe("DROP INDEX IF EXISTS [idx] ON [users]")
    expect(new DDLPrinter("pg").print(node).sql).toBe('DROP INDEX IF EXISTS "idx"')
  })
})
