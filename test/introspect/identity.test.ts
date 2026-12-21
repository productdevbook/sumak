import { describe, expect, it } from "vitest"

import type { Driver } from "../../src/driver/types.ts"
import { generateSchemaCode } from "../../src/introspect/generate.ts"
import { introspectMssql } from "../../src/introspect/mssql.ts"
import type { IntrospectedColumn, IntrospectedSchema } from "../../src/introspect/types.ts"
import { mockDriver } from "../helpers/driver.ts"

const column = (patch: Partial<IntrospectedColumn> & { name: string }): IntrospectedColumn => ({
  dataType: "integer",
  nullable: false,
  isPrimaryKey: false,
  isUnique: false,
  ...patch,
})

const generate = (columns: IntrospectedColumn[]): string =>
  generateSchemaCode({
    dialect: "pg",
    tables: [{ name: "accounts", columns }],
  } satisfies IntrospectedSchema)

describe("generateSchemaCode of an identity column", () => {
  it("emits the identity call in place of .notNull() and keeps the key", () => {
    const code = generate([
      column({ name: "id", isPrimaryKey: true, identity: { kind: "always" } }),
      column({
        name: "ticket_no",
        dataType: "bigint",
        identity: { kind: "byDefault", startWith: "1000", incrementBy: "5" },
      }),
      column({
        name: "huge",
        dataType: "bigint",
        identity: { kind: "always", startWith: "9007199254740993" },
      }),
    ])
    expect(code).toContain("id: integer().generatedAlwaysAsIdentity().primaryKey()")
    expect(code).toContain(
      "ticketNo: bigint().generatedByDefaultAsIdentity({ startWith: 1000, incrementBy: 5 })",
    )
    expect(code).toContain(
      "huge: bigint().generatedAlwaysAsIdentity({ startWith: 9007199254740993n })",
    )
    expect(code).not.toContain("generatedAlwaysAsIdentity().notNull()")
  })
})

function mssqlDriver(columns: object[]): Driver {
  return mockDriver("mssql", {
    async query(sql: string) {
      if (/FROM INFORMATION_SCHEMA\.TABLES/i.test(sql)) return [{ TABLE_NAME: "t" }]
      if (/FROM INFORMATION_SCHEMA\.COLUMNS/i.test(sql)) return columns as never
      return []
    },
    async execute() {
      return { affected: 0 }
    },
  })
}

const mssqlColumn = (
  name: string,
  dataType: string,
  seed: string | null,
  increment: string | null,
) => ({
  TABLE_NAME: "t",
  COLUMN_NAME: name,
  IS_NULLABLE: "NO",
  DATA_TYPE: dataType,
  COLUMN_DEFAULT: null,
  is_identity: 1,
  seed_value: seed,
  increment_value: increment,
})

describe("introspectMssql of an IDENTITY column", () => {
  it("IDENTITY(1,1) on int and bigint stays serial and bigserial", async () => {
    const schema = await introspectMssql(
      mssqlDriver([mssqlColumn("a", "int", "1", "1"), mssqlColumn("b", "bigint", "1", "1")]),
    )
    const [a, b] = schema.tables[0]!.columns
    expect([a!.dataType, a!.identity]).toEqual(["serial", undefined])
    expect([b!.dataType, b!.identity]).toEqual(["bigserial", undefined])
  })

  it("another seed or increment is an identity column with the options", async () => {
    const schema = await introspectMssql(
      mssqlDriver([
        mssqlColumn("a", "int", "1000", "1"),
        mssqlColumn("b", "bigint", "5", "2"),
        mssqlColumn("c", "smallint", "1", "1"),
      ]),
    )
    const [a, b, c] = schema.tables[0]!.columns
    expect([a!.dataType, a!.identity]).toEqual(["integer", { kind: "always", startWith: "1000" }])
    expect([b!.dataType, b!.identity]).toEqual([
      "bigint",
      { kind: "always", startWith: "5", incrementBy: "2" },
    ])
    expect([c!.dataType, c!.identity]).toEqual(["smallint", { kind: "always" }])
  })
})
