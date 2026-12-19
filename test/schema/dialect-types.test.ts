import { describe, expect, expectTypeOf, it } from "vitest"

import { InvalidSchemaError } from "../../src/errors.ts"
import * as core from "../../src/index.ts"
import * as mssqlEntry from "../../src/mssql.ts"
import * as mysqlEntry from "../../src/mysql.ts"
import * as pgEntry from "../../src/pg.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import type { InferSelectModel } from "../../src/schema/types.ts"
import * as sqliteEntry from "../../src/sqlite.ts"

const { tinyint, mediumint, decimal, year } = mysqlEntry
const { blob } = sqliteEntry
const { nvarchar, datetime2, money } = mssqlEntry

describe("MySQL, SQLite and SQL Server column factories", () => {
  it("each sits in its own dialect entry and nowhere else", () => {
    for (const name of ["tinyint", "mediumint", "decimal", "year"]) {
      expect(mysqlEntry).toHaveProperty(name)
    }
    expect(sqliteEntry).toHaveProperty("blob")
    for (const name of ["nvarchar", "datetime2", "money"]) expect(mssqlEntry).toHaveProperty(name)
    for (const name of ["tinyint", "mediumint", "year", "blob", "nvarchar", "datetime2", "money"]) {
      expect(core).not.toHaveProperty(name)
      expect(pgEntry).not.toHaveProperty(name)
    }
    expect(core).not.toHaveProperty("decimal")
  })

  it("names the type", () => {
    expect(tinyint()._def.dataType).toBe("tinyint")
    expect(tinyint({ unsigned: true })._def.dataType).toBe("tinyint unsigned")
    expect(mediumint({ unsigned: true })._def.dataType).toBe("mediumint unsigned")
    expect(decimal(10, 2)._def.dataType).toBe("decimal(10,2)")
    expect(year()._def.dataType).toBe("year")
    expect(blob()._def.dataType).toBe("blob")
    expect(nvarchar(50)._def.dataType).toBe("nvarchar(50)")
    expect(nvarchar("max")._def.dataType).toBe("nvarchar(max)")
    expect(datetime2(3)._def.dataType).toBe("datetime2(3)")
    expect(datetime2()._def.dataType).toBe("datetime2(7)")
    expect(money()._def.dataType).toBe("money")
  })

  it("refuses arguments the database refuses", () => {
    expect(() => decimal(0, 0)).toThrow(InvalidSchemaError)
    expect(() => decimal(66, 0)).toThrow(InvalidSchemaError)
    expect(() => decimal(10, 11)).toThrow(InvalidSchemaError)
    expect(() => decimal(10, 31)).toThrow(InvalidSchemaError)
    expect(() => nvarchar(0)).toThrow(InvalidSchemaError)
    expect(() => nvarchar(4001)).toThrow(InvalidSchemaError)
    expect(() => datetime2(8)).toThrow(InvalidSchemaError)
    expect(() => datetime2(-1)).toThrow(InvalidSchemaError)
  })

  it("decimal and money select as strings, datetime2 as a Date", () => {
    const schema = defineSchema({
      tables: {
        t: {
          id: serial().primaryKey(),
          price: decimal(10, 2).notNull(),
          cost: money().notNull(),
          madeAt: datetime2(3),
          level: tinyint({ unsigned: true }),
          label: nvarchar(20),
          raw: blob(),
        },
      },
    })
    type Row = InferSelectModel<typeof schema.tables.t>
    expectTypeOf<Row["price"]>().toEqualTypeOf<string>()
    expectTypeOf<Row["cost"]>().toEqualTypeOf<string>()
    expectTypeOf<Row["madeAt"]>().toEqualTypeOf<Date | null>()
    expectTypeOf<Row["label"]>().toEqualTypeOf<string | null>()
    expectTypeOf<Row["raw"]>().toEqualTypeOf<Uint8Array | null>()
  })

  it("decodes decimal strings without a float round trip", () => {
    const codec = decimal(20, 6)._def.codec!
    expect(codec.decode("12345678901234.123456", "mysql")).toBe("12345678901234.123456")
    expect(codec.decode(12.5, "mysql")).toBe("12.5")
    expect(codec.decode(12.5, "mssql")).toBe("12.500000")
  })
})

describe("SQLite table options", () => {
  const cols = { k: text().primaryKey(), v: blob() }

  it("keeps strict and withoutRowid on the definition", () => {
    const t = defineTable("kv", cols, { strict: true, withoutRowid: true })
    expect(t.strict).toBe(true)
    expect(t.withoutRowid).toBe(true)
  })

  it("refuses WITHOUT ROWID without a primary key", () => {
    expect(() =>
      defineSchema({
        tables: { kv: defineTable("kv", { k: text(), v: blob() }, { withoutRowid: true }) },
      }),
    ).toThrow(InvalidSchemaError)
  })

  it("refuses serial in a WITHOUT ROWID table", () => {
    expect(() =>
      defineSchema({
        tables: { kv: defineTable("kv", { id: serial().primaryKey() }, { withoutRowid: true }) },
      }),
    ).toThrow(InvalidSchemaError)
  })

  it("accepts a composite key through the table constraints", () => {
    expect(() =>
      defineSchema({
        tables: {
          kv: defineTable(
            "kv",
            { a: integer().notNull(), b: integer().notNull() },
            { withoutRowid: true, constraints: { primaryKey: ["a", "b"] } },
          ),
        },
      }),
    ).not.toThrow()
  })

  it("refuses a custom SQLite type a STRICT table does not allow", () => {
    const geo = core.customType<{ data: string }>({ dataType: { sqlite: "NUMERIC" } })
    expect(() =>
      defineSchema({
        tables: { t: defineTable("t", { id: integer().primaryKey(), g: geo() }, { strict: true }) },
      }),
    ).toThrow(InvalidSchemaError)
    const ok = core.customType<{ data: string }>({ dataType: { sqlite: "ANY" } })
    expect(() =>
      defineSchema({
        tables: { t: defineTable("t", { id: integer().primaryKey(), g: ok() }, { strict: true }) },
      }),
    ).not.toThrow()
  })
})
