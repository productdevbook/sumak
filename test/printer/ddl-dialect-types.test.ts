import { describe, expect, it } from "vitest"

import { generateDDL } from "../../src/builder/ddl/db.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { datetime2, money, nvarchar } from "../../src/mssql.ts"
import { decimal, mediumint, tinyint, year } from "../../src/mysql.ts"
import { sql } from "../../src/query/sql.ts"
import {
  bigint,
  boolean,
  bytea,
  customType,
  doublePrecision,
  integer,
  real,
  serial,
  smallint,
  text,
  timestamp,
  timestamptz,
  uuid,
  varchar,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { blob } from "../../src/sqlite.ts"
import { sumak } from "../../src/sumak.ts"

const ddl = (dialect: Parameters<typeof sumak>[0]["dialect"], schema: unknown): string[] =>
  generateDDL(sumak({ dialect, schema: schema as never })).map((q) => q.sql)

describe("MySQL types", () => {
  const schema = defineSchema({
    casing: "snake_case",
    tables: {
      mysql_things: {
        id: serial().primaryKey(),
        smallCount: tinyint({ unsigned: true }).notNull(),
        flagLevel: tinyint(),
        midSize: mediumint({ unsigned: true }),
        midSigned: mediumint(),
        unitPrice: decimal(10, 2).notNull(),
        wholeAmt: decimal(12),
        madeYear: year(),
        createdAt: timestamp()
          .notNull()
          .defaultTo(sql`CURRENT_TIMESTAMP`),
        seenAt: timestamptz(),
      },
    },
  })

  it("prints each under its database name, and timestamps as datetime(6)", () => {
    expect(ddl(mysqlDialect(), schema)).toEqual([
      "CREATE TABLE `mysql_things` (`id` int PRIMARY KEY AUTO_INCREMENT NOT NULL, `small_count` tinyint unsigned NOT NULL, `flag_level` tinyint, `mid_size` mediumint unsigned, `mid_signed` mediumint, `unit_price` decimal(10,2) NOT NULL, `whole_amt` decimal(12,0), `made_year` year, `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), `seen_at` datetime(6))",
    ])
  })

  it.each([
    ["pg", pgDialect()],
    ["sqlite", sqliteDialect()],
    ["mssql", mssqlDialect()],
  ])("refuses a MySQL-only type on %s", (_, dialect) => {
    const only = defineSchema({ tables: { t: { a: tinyint() } } })
    expect(() => ddl(dialect, only)).toThrow(UnsupportedDialectFeatureError)
    const yr = defineSchema({ tables: { t: { a: year() } } })
    expect(() => ddl(dialect, yr)).toThrow(UnsupportedDialectFeatureError)
  })

  it("decimal is portable", () => {
    const s = defineSchema({ tables: { t: { a: decimal(10, 2) } } })
    expect(ddl(pgDialect(), s)).toEqual(['CREATE TABLE "t" ("a" decimal(10,2))'])
    expect(ddl(mssqlDialect(), s)).toEqual(["CREATE TABLE [t] ([a] decimal(10,2))"])
    expect(ddl(sqliteDialect(), s)).toEqual(['CREATE TABLE "t" ("a" decimal(10,2))'])
  })
})

describe("SQL Server types", () => {
  const schema = defineSchema({
    casing: "snake_case",
    tables: {
      mssql_things: {
        id: serial().primaryKey(),
        shortName: nvarchar(50).notNull(),
        longNote: nvarchar("max"),
        madeAt: datetime2(3),
        madeAtFull: datetime2(),
        unitCost: money().notNull(),
      },
    },
  })

  it("prints each under its database name", () => {
    expect(ddl(mssqlDialect(), schema)).toEqual([
      "CREATE TABLE [mssql_things] ([id] int PRIMARY KEY IDENTITY(1,1) NOT NULL, [short_name] nvarchar(50) NOT NULL, [long_note] nvarchar(max), [made_at] datetime2(3), [made_at_full] datetime2(7), [unit_cost] money NOT NULL)",
    ])
  })

  it.each([
    ["pg", pgDialect()],
    ["mysql", mysqlDialect()],
    ["sqlite", sqliteDialect()],
  ])("refuses a SQL Server-only type on %s", (_, dialect) => {
    expect(() => ddl(dialect, schema)).toThrow(UnsupportedDialectFeatureError)
  })
})

describe("SQLite blob and table options", () => {
  const schema = defineSchema({
    casing: "snake_case",
    tables: {
      kv_store: defineTable(
        "kv_store",
        { theKey: text().primaryKey(), payloadBytes: blob(), hits: integer().notNull() },
        { strict: true, withoutRowid: true },
      ),
      loose_one: defineTable("loose_one", { id: integer().primaryKey(), raw: blob() }),
      only_rowid: defineTable("only_rowid", { id: integer().primaryKey() }, { withoutRowid: true }),
    },
  })

  it("prints the options after the closing parenthesis", () => {
    expect(ddl(sqliteDialect(), schema)).toEqual([
      'CREATE TABLE "kv_store" ("the_key" TEXT PRIMARY KEY NOT NULL, "payload_bytes" BLOB, "hits" INTEGER NOT NULL) STRICT, WITHOUT ROWID',
      'CREATE TABLE "loose_one" ("id" integer PRIMARY KEY NOT NULL, "raw" blob)',
      'CREATE TABLE "only_rowid" ("id" integer PRIMARY KEY NOT NULL) WITHOUT ROWID',
    ])
  })

  it("maps every portable type onto a type a STRICT table allows", () => {
    const s = defineSchema({
      casing: "snake_case",
      tables: {
        strict_all: defineTable(
          "strict_all",
          {
            aBool: boolean(),
            aSmall: smallint(),
            anInt: integer(),
            aBig: bigint(),
            aReal: real(),
            aDouble: doublePrecision(),
            aBytea: bytea(),
            aBlob: blob(),
            aText: text(),
            aVarchar: varchar(10),
            aUuid: uuid(),
            aStamp: timestamp(),
            aStampTz: timestamptz(),
            aDec: decimal(10, 2),
          },
          { strict: true },
        ),
      },
    })
    expect(ddl(sqliteDialect(), s)).toEqual([
      'CREATE TABLE "strict_all" ("a_bool" INTEGER, "a_small" INTEGER, "an_int" INTEGER, "a_big" INTEGER, "a_real" REAL, "a_double" REAL, "a_bytea" BLOB, "a_blob" BLOB, "a_text" TEXT, "a_varchar" TEXT, "a_uuid" TEXT, "a_stamp" TEXT, "a_stamp_tz" TEXT, "a_dec" TEXT) STRICT',
    ])
  })

  it("keeps a custom SQLite type as written in a STRICT table", () => {
    const any = customType<{ data: string }>({ dataType: { sqlite: "ANY" } })
    const s = defineSchema({
      tables: { t: defineTable("t", { id: integer().primaryKey(), v: any() }, { strict: true }) },
    })
    expect(ddl(sqliteDialect(), s)).toEqual([
      'CREATE TABLE "t" ("id" INTEGER PRIMARY KEY NOT NULL, "v" ANY) STRICT',
    ])
  })

  it("ignores the options on the other dialects", () => {
    const s = defineSchema({
      tables: { t: defineTable("t", { id: integer().primaryKey() }, { strict: true }) },
    })
    expect(ddl(pgDialect(), s)).toEqual(['CREATE TABLE "t" ("id" integer PRIMARY KEY NOT NULL)'])
    expect(ddl(mysqlDialect(), s)).toEqual(["CREATE TABLE `t` (`id` integer PRIMARY KEY NOT NULL)"])
  })

  it("refuses blob outside SQLite", () => {
    const s = defineSchema({ tables: { t: { a: blob() } } })
    expect(() => ddl(pgDialect(), s)).toThrow(UnsupportedDialectFeatureError)
    expect(() => ddl(mysqlDialect(), s)).toThrow(UnsupportedDialectFeatureError)
  })
})
