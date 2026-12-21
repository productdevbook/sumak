import { describe, expect, it } from "vitest"

import type { Driver } from "../../src/driver/types.ts"
import { generateSchemaCode } from "../../src/introspect/generate.ts"
import { introspectMssql } from "../../src/introspect/mssql.ts"
import { introspectMysql, parseEnumValues } from "../../src/introspect/mysql.ts"
import type { IntrospectedColumn, IntrospectedSchema } from "../../src/introspect/types.ts"
import { mockDriver } from "../helpers/driver.ts"

function driverOf(rowsets: Array<[RegExp, unknown[]]>): Driver {
  return mockDriver("mysql", {
    async query(sql: string) {
      for (const [pattern, rows] of rowsets) {
        if (pattern.test(sql)) return rows as Record<string, unknown>[]
      }
      return []
    },
    async execute() {
      return { affected: 0 }
    },
  })
}

const mysqlColumn = (name: string, data_type: string, column_type: string) => ({
  table_name: "t",
  column_name: name,
  is_nullable: "YES",
  data_type,
  column_type,
  column_default: null,
  column_key: "",
  extra: "",
})

const readMysql = async (cols: ReturnType<typeof mysqlColumn>[]) =>
  (
    await introspectMysql(
      driverOf([
        [/FROM information_schema\.tables/i, [{ table_name: "t" }]],
        [/FROM information_schema\.columns/i, cols],
      ]),
    )
  ).tables[0]!.columns

describe("the value type of a customType", () => {
  it.each([
    ["pg", "timestamp(3) without time zone", "Date"],
    ["pg", "time(3) without time zone", "string"],
    ["mysql", "blob", "Uint8Array"],
    ["mysql", "binary(16)", "Uint8Array"],
    ["mysql", "datetime(3)", "Date"],
    ["mysql", "int unsigned", "number"],
    ["mssql", "varbinary(16)", "Uint8Array"],
    ["mssql", "timestamp", "Uint8Array"],
    ["mssql", "time(3)", "Date"],
    ["mssql", "decimal(10,2)", "number"],
    ["mssql", "varchar(40)", "string"],
  ] as const)("on %s, %s is what the driver returns: %s", (dialect, customType, data) => {
    const code = generateSchemaCode({
      dialect,
      tables: [
        {
          name: "t",
          columns: [
            {
              name: "a",
              dataType: "x",
              customType,
              nullable: true,
              isPrimaryKey: false,
              isUnique: false,
            },
          ],
        },
      ],
    })
    expect(code).toContain(`customType<{ data: ${data} }>`)
  })

  it("reads bigint unsigned as a bigint, like bigint()", () => {
    const code = generateSchemaCode({
      dialect: "mysql",
      tables: [
        {
          name: "t",
          columns: [
            {
              name: "a",
              dataType: "bigint",
              customType: "bigint unsigned",
              nullable: true,
              isPrimaryKey: false,
              isUnique: false,
            },
          ],
        },
      ],
    })
    expect(code).toContain(
      'customType<{ data: bigint }>({ dataType: { mysql: "bigint unsigned" }, codec: { name: "bigint unsigned", encode: (v) => v, decode: (v) => BigInt(v as string | number) } })',
    )
  })
})

describe("a unique index MySQL also marks on its column", () => {
  it("is listed once when a constraint cannot say it", async () => {
    const live = await introspectMysql(
      driverOf([
        [/FROM information_schema\.tables/i, [{ table_name: "t" }]],
        [
          /FROM information_schema\.columns/i,
          [{ ...mysqlColumn("a", "int", "int"), column_key: "UNI" }],
        ],
        [
          /FROM information_schema\.table_constraints/i,
          [
            {
              table_name: "t",
              constraint_name: "ux",
              constraint_type: "UNIQUE",
              column_name: "a",
              ordinal_position: 1,
            },
          ],
        ],
        [
          /FROM information_schema\.statistics/i,
          [
            {
              table_name: "t",
              index_name: "ux",
              column_name: "a",
              seq_in_index: 1,
              non_unique: 0,
              index_type: "BTREE",
              collation: "D",
              sub_part: null,
            },
          ],
        ],
      ]),
    )
    expect(live.tables[0]!.columns[0]!.isUnique).toBe(false)
    expect(live.tables[0]!.indexes).toEqual([
      { name: "ux", columns: [{ column: "a", direction: "desc" }], unique: true },
    ])
  })
})

describe("a computed column of SQL Server", () => {
  it.each([
    [false, true],
    [true, false],
  ])(
    "PERSISTED %s that the server reports NOT NULL is nullable: %s",
    async (persisted, nullable) => {
      const live = await introspectMssql(
        driverOf([
          [/FROM INFORMATION_SCHEMA\.TABLES/, [{ TABLE_NAME: "t" }]],
          [
            /FROM INFORMATION_SCHEMA\.COLUMNS/,
            [
              {
                TABLE_NAME: "t",
                COLUMN_NAME: "g",
                IS_NULLABLE: "NO",
                DATA_TYPE: "int",
                COLUMN_DEFAULT: null,
                computed: "(isnull([a],(0)))",
                is_persisted: persisted,
                is_identity: 0,
                seed_value: null,
                increment_value: null,
              },
            ],
          ],
        ]),
      )
      expect(live.tables[0]!.columns[0]!.nullable).toBe(nullable)
    },
  )
})

describe("MySQL introspection of the types", () => {
  it("reads the integer, decimal and year types as their factories", async () => {
    const cols = await readMysql([
      mysqlColumn("a", "tinyint", "tinyint unsigned"),
      mysqlColumn("b", "tinyint", "tinyint(4)"),
      mysqlColumn("c", "mediumint", "mediumint(8) unsigned"),
      mysqlColumn("d", "decimal", "decimal(10,2)"),
      mysqlColumn("e", "year", "year"),
      mysqlColumn("f", "tinyint", "tinyint(1)"),
    ])
    expect(cols.map((c) => [c.dataType, c.typeArgs, c.unsigned])).toEqual([
      ["tinyint", undefined, true],
      ["tinyint", undefined, undefined],
      ["mediumint", undefined, true],
      ["decimal", [10, 2], undefined],
      ["year", undefined, undefined],
      ["boolean", undefined, undefined],
    ])
  })

  it("maps datetime(6) to timestamp and any other precision to a custom type", async () => {
    const cols = await readMysql([
      mysqlColumn("a", "datetime", "datetime(6)"),
      mysqlColumn("b", "datetime", "datetime"),
      mysqlColumn("c", "datetime", "datetime(3)"),
      mysqlColumn("d", "timestamp", "timestamp"),
      mysqlColumn("e", "timestamp", "timestamp(6)"),
    ])
    expect(cols.map((c) => [c.dataType, c.customType])).toEqual([
      ["timestamp", undefined],
      ["timestamp", "datetime"],
      ["timestamp", "datetime(3)"],
      ["timestamp", "timestamp"],
      ["timestamp", "timestamp(6)"],
    ])
  })

  it("reads an ENUM as text with oneOf, unescaping quotes and backslashes", async () => {
    const cols = await readMysql([mysqlColumn("a", "enum", "enum('a','it''s','b\\\\c','50%')")])
    expect(cols[0]!.dataType).toBe("text")
    expect(cols[0]!.oneOf).toEqual(["a", "it's", "b\\c", "50%"])
  })

  it("parseEnumValues refuses what it cannot read", () => {
    expect(parseEnumValues("varchar(10)")).toBeUndefined()
    expect(parseEnumValues("enum('a',")).toBeUndefined()
  })
})

describe("SQL Server introspection of the types", () => {
  const column = (name: string, type: string, extra: Record<string, unknown> = {}) => ({
    TABLE_NAME: "t",
    COLUMN_NAME: name,
    IS_NULLABLE: "YES",
    DATA_TYPE: type,
    COLUMN_DEFAULT: null,
    is_identity: 0,
    ...extra,
  })

  it("reads nvarchar(n), datetime2(p) and money as their factories", async () => {
    const schema = await introspectMssql(
      driverOf([
        [/FROM INFORMATION_SCHEMA\.TABLES/i, [{ TABLE_NAME: "t" }]],
        [
          /FROM INFORMATION_SCHEMA\.COLUMNS/i,
          [
            column("a", "nvarchar", { CHARACTER_MAXIMUM_LENGTH: 40 }),
            column("b", "nvarchar", { CHARACTER_MAXIMUM_LENGTH: -1 }),
            column("c", "datetime2", { DATETIME_PRECISION: 3 }),
            column("d", "money"),
          ],
        ],
      ]),
    )
    expect(schema.tables[0]!.columns.map((c) => [c.dataType, c.typeArgs])).toEqual([
      ["nvarchar", [40]],
      ["text", undefined],
      ["datetime2", [3]],
      ["money", undefined],
    ])
  })
})

const col = (
  c: Partial<IntrospectedColumn> & { name: string; dataType: string },
): IntrospectedColumn => ({ nullable: true, isPrimaryKey: false, isUnique: false, ...c })

const schemaOf = (
  dialect: IntrospectedSchema["dialect"],
  columns: IntrospectedColumn[],
  table: Partial<IntrospectedSchema["tables"][number]> = {},
): IntrospectedSchema => ({
  dialect,
  tables: [
    {
      name: "t",
      columns: [
        col({ name: "id", dataType: "integer", nullable: false, isPrimaryKey: true }),
        ...columns,
      ],
      ...table,
    },
  ],
})

describe("generateSchemaCode on the dialect types", () => {
  it("imports MySQL factories from sumak/mysql and renders unsigned", () => {
    const code = generateSchemaCode(
      schemaOf("mysql", [
        col({ name: "a", dataType: "tinyint", unsigned: true }),
        col({ name: "b", dataType: "decimal", typeArgs: [10, 2] }),
        col({ name: "c", dataType: "year" }),
        col({ name: "d", dataType: "mediumint" }),
      ]),
    )
    expect(code).toContain('import { decimal, mediumint, tinyint, year } from "sumak/mysql"')
    expect(code).toContain("a: tinyint({ unsigned: true }),")
    expect(code).toContain("b: decimal(10, 2),")
    expect(code).toContain("c: year(),")
    expect(code).toContain("d: mediumint(),")
  })

  it("declares a MySQL datetime precision as a custom type for mysql", () => {
    const code = generateSchemaCode(
      schemaOf("mysql", [col({ name: "a", dataType: "timestamp", customType: "datetime(3)" })]),
    )
    expect(code).toContain(
      'const datetime_3_ = customType<{ data: Date }>({ dataType: { mysql: "datetime(3)" } })',
    )
  })

  it("renders oneOf and imports the SQL Server factories", () => {
    const code = generateSchemaCode(
      schemaOf("mssql", [
        col({ name: "a", dataType: "nvarchar", typeArgs: [40] }),
        col({ name: "b", dataType: "datetime2", typeArgs: [3] }),
        col({ name: "c", dataType: "money" }),
      ]),
    )
    expect(code).toContain('import { datetime2, money, nvarchar } from "sumak/mssql"')
    expect(code).toContain("a: nvarchar(40),")
    expect(code).toContain("b: datetime2(3),")
    expect(code).toContain("c: money(),")
  })

  it("renders blob and the STRICT and WITHOUT ROWID options for SQLite", () => {
    const code = generateSchemaCode(
      schemaOf("sqlite", [col({ name: "a", dataType: "blob" })], {
        strict: true,
        withoutRowid: true,
      }),
    )
    expect(code).toContain('import { blob } from "sumak/sqlite"')
    expect(code).toContain("a: blob(),")
    expect(code).toMatch(/strict: true,\n\s+withoutRowid: true,/)
  })

  it("turns a named CHECK of values into oneOf on PostgreSQL and SQLite, and keeps the others", () => {
    const pg = generateSchemaCode(
      schemaOf(
        "pg",
        [col({ name: "s", dataType: "text" }), col({ name: "n", dataType: "integer" })],
        {
          constraints: {
            checks: [
              {
                name: "t_s_check",
                expression:
                  "((s)::text = ANY ((ARRAY['a'::character varying, 'it''s'::character varying, '50%'::character varying])::text[]))",
              },
              { name: "t_n_check", expression: "(n > 0)" },
            ],
          },
        },
      ),
    )
    expect(pg).toContain('s: text().oneOf(["a","it\'s","50%"]),')
    expect(pg).toContain('{ name: "t_n_check", expression: "(n > 0)" },')
    expect(pg).not.toContain("t_s_check")
  })

  it("leaves a CHECK that is not a list of values for the column alone", () => {
    const code = generateSchemaCode(
      schemaOf("sqlite", [col({ name: "s", dataType: "text" })], {
        constraints: {
          checks: [{ name: "t_s_check", expression: "(length(s) > 3 OR s IN ('a'))" }],
        },
      }),
    )
    expect(code).not.toContain("oneOf")
    expect(code).toContain("t_s_check")
  })
})
