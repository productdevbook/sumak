import { describe, expect, it } from "vitest"

import { compileDDL } from "../../src/ddl.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError, SecurityError } from "../../src/errors.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { DDLPrinter } from "../../src/printer/ddl.ts"
import {
  bigint,
  bigserial,
  boolean,
  bytea,
  char,
  ColumnBuilder,
  date,
  doublePrecision,
  integer,
  interval,
  json,
  jsonb,
  numeric,
  real,
  serial,
  smallint,
  text,
  time,
  timestamp,
  timestamptz,
  uuid,
  varchar,
  enumType,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"
import { validateDataType } from "../../src/utils/security.ts"

const dialects = {
  pg: () => pgDialect(),
  sqlite: sqliteDialect,
  mysql: () => mysqlDialect(),
  mssql: mssqlDialect,
}

type Name = keyof typeof dialects

function ddl(name: Name, from: Record<string, any>, to: Record<string, any>): string {
  const db = sumak({ dialect: dialects[name](), schema: defineSchema({ tables: to }) })
  return diffSchemas(from, to)
    .map((node) => compileDDL(db, node).sql)
    .join("; ")
}

const create = (name: Name, tables: Record<string, any>) => ddl(name, {}, tables)

const everyType = () => ({
  a_integer: integer(),
  a_bigint: bigint(),
  a_smallint: smallint(),
  a_text: text(),
  a_varchar: varchar(50),
  a_varchar_big: varchar(5000),
  a_char: char(3),
  a_boolean: boolean().defaultTo(true),
  a_timestamp: timestamp(),
  a_timestamptz: timestamptz(),
  a_date: date(),
  a_time: time(),
  a_uuid: uuid(),
  a_json: json(),
  a_jsonb: jsonb(),
  a_numeric: numeric(10, 2),
  a_real: real(),
  a_double: doublePrecision(),
  a_bytea: bytea(),
})

describe("column factories print the dialect's own type names", () => {
  it("pg keeps every factory name", () => {
    expect(create("pg", { t: everyType() })).toBe(
      'CREATE TABLE "t" ("a_integer" integer, "a_bigint" bigint, "a_smallint" smallint, "a_text" text, "a_varchar" varchar(50), "a_varchar_big" varchar(5000), "a_char" char(3), "a_boolean" boolean DEFAULT TRUE, "a_timestamp" timestamp, "a_timestamptz" timestamptz, "a_date" date, "a_time" time, "a_uuid" uuid, "a_json" json, "a_jsonb" jsonb, "a_numeric" numeric(10,2), "a_real" real, "a_double" double precision, "a_bytea" bytea)',
    )
  })

  it("sqlite gives json, jsonb and uuid TEXT affinity and bytea BLOB", () => {
    expect(create("sqlite", { t: everyType() })).toBe(
      'CREATE TABLE "t" ("a_integer" integer, "a_bigint" bigint, "a_smallint" smallint, "a_text" text, "a_varchar" varchar(50), "a_varchar_big" varchar(5000), "a_char" char(3), "a_boolean" boolean DEFAULT TRUE, "a_timestamp" timestamp, "a_timestamptz" timestamptz, "a_date" date, "a_time" time, "a_uuid" text, "a_json" text, "a_jsonb" text, "a_numeric" numeric(10,2), "a_real" real, "a_double" double precision, "a_bytea" blob)',
    )
  })

  it("mysql replaces only the names it rejects", () => {
    expect(create("mysql", { t: everyType() })).toBe(
      "CREATE TABLE `t` (`a_integer` integer, `a_bigint` bigint, `a_smallint` smallint, `a_text` text, `a_varchar` varchar(50), `a_varchar_big` varchar(5000), `a_char` char(3), `a_boolean` boolean DEFAULT TRUE, `a_timestamp` datetime(6), `a_timestamptz` datetime(6), `a_date` date, `a_time` time, `a_uuid` char(36), `a_json` json, `a_jsonb` json, `a_numeric` numeric(10,2), `a_real` real, `a_double` double precision, `a_bytea` longblob)",
    )
  })

  it("mssql maps to its own types and prints a boolean default as 1", () => {
    expect(create("mssql", { t: everyType() })).toBe(
      "CREATE TABLE [t] ([a_integer] integer, [a_bigint] bigint, [a_smallint] smallint, [a_text] nvarchar(max), [a_varchar] nvarchar(50), [a_varchar_big] nvarchar(max), [a_char] nchar(3), [a_boolean] bit DEFAULT 1, [a_timestamp] datetime2, [a_timestamptz] datetimeoffset, [a_date] date, [a_time] time, [a_uuid] uniqueidentifier, [a_json] nvarchar(max), [a_jsonb] nvarchar(max), [a_numeric] numeric(10,2), [a_real] real, [a_double] float, [a_bytea] varbinary(max))",
    )
  })
})

describe("serial and bigserial", () => {
  const serialTable = { t: { id: serial().primaryKey(), label: text() } }
  const bigserialTable = { t: { id: bigserial().primaryKey() } }

  it("pg is unchanged", () => {
    expect(create("pg", serialTable)).toBe(
      'CREATE TABLE "t" ("id" serial PRIMARY KEY NOT NULL, "label" text)',
    )
    expect(create("pg", bigserialTable)).toBe(
      'CREATE TABLE "t" ("id" bigserial PRIMARY KEY NOT NULL)',
    )
  })

  it("sqlite makes a primary key a rowid alias", () => {
    expect(create("sqlite", serialTable)).toBe(
      'CREATE TABLE "t" ("id" integer PRIMARY KEY NOT NULL, "label" text)',
    )
    expect(create("sqlite", bigserialTable)).toBe(
      'CREATE TABLE "t" ("id" integer PRIMARY KEY NOT NULL)',
    )
  })

  it("sqlite refuses a serial that is not the primary key", () => {
    expect(() => create("sqlite", { t: { id: bigserial() } })).toThrow(
      UnsupportedDialectFeatureError,
    )
    expect(() => create("sqlite", { t: { id: serial() } })).toThrow(/not the primary key/)
  })

  it("mysql maps serial to int and bigserial to bigint, both AUTO_INCREMENT", () => {
    expect(create("mysql", serialTable)).toBe(
      "CREATE TABLE `t` (`id` int PRIMARY KEY AUTO_INCREMENT NOT NULL, `label` text)",
    )
    expect(create("mysql", bigserialTable)).toBe(
      "CREATE TABLE `t` (`id` bigint PRIMARY KEY AUTO_INCREMENT NOT NULL)",
    )
  })

  it("mysql accepts a serial that is a unique key and refuses one that is no key", () => {
    expect(create("mysql", { t: { id: serial().unique() } })).toBe(
      "CREATE TABLE `t` (`id` int AUTO_INCREMENT NOT NULL, CONSTRAINT `t_id_key` UNIQUE (`id`))",
    )
    expect(() => create("mysql", { t: { id: serial() } })).toThrow(/not a key/)
  })

  it("pg and mssql keep a serial that is not a key", () => {
    expect(create("pg", { t: { id: serial() } })).toBe('CREATE TABLE "t" ("id" serial NOT NULL)')
    expect(create("mssql", { t: { id: serial() } })).toBe(
      "CREATE TABLE [t] ([id] int IDENTITY(1,1) NOT NULL)",
    )
  })

  it("mssql uses IDENTITY", () => {
    expect(create("mssql", serialTable)).toBe(
      "CREATE TABLE [t] ([id] int PRIMARY KEY IDENTITY(1,1) NOT NULL, [label] nvarchar(max))",
    )
    expect(create("mssql", bigserialTable)).toBe(
      "CREATE TABLE [t] ([id] bigint PRIMARY KEY IDENTITY(1,1) NOT NULL)",
    )
    expect(create("mssql", { t: { id: bigserial() } })).toBe(
      "CREATE TABLE [t] ([id] bigint IDENTITY(1,1) NOT NULL)",
    )
  })

  it("mssql does not repeat IDENTITY when autoIncrement is also set", () => {
    const db = sumak({ dialect: mssqlDialect(), schema: defineSchema({ tables: {} }) })
    const sql = compileDDL(db, {
      type: "create_table",
      table: { type: "table_ref", name: "t" },
      columns: [{ type: "column_definition", name: "id", dataType: "serial", autoIncrement: true }],
      constraints: [],
    }).sql
    expect(sql).toBe("CREATE TABLE [t] ([id] int IDENTITY(1,1))")
  })
})

describe("adding and altering columns", () => {
  const before = { t: { a: integer() } }

  it("maps the type of an added column", () => {
    const after = { t: { a: integer(), b: boolean().notNull().defaultTo(false), u: uuid() } }
    expect(ddl("pg", before, after)).toBe(
      'ALTER TABLE "t" ADD COLUMN "b" boolean NOT NULL DEFAULT FALSE, ADD COLUMN "u" uuid',
    )
    expect(ddl("sqlite", before, after)).toBe(
      'ALTER TABLE "t" ADD COLUMN "b" boolean NOT NULL DEFAULT FALSE; ALTER TABLE "t" ADD COLUMN "u" text',
    )
    expect(ddl("mysql", before, after)).toBe(
      "ALTER TABLE `t` ADD COLUMN `b` boolean NOT NULL DEFAULT FALSE, ADD COLUMN `u` char(36)",
    )
    expect(ddl("mssql", before, after)).toBe(
      "ALTER TABLE [t] ADD [b] bit NOT NULL DEFAULT 0; ALTER TABLE [t] ADD [u] uniqueidentifier",
    )
  })

  it("maps the type of an altered column", () => {
    const after = { t: { a: timestamptz() } }
    expect(ddl("pg", before, after)).toBe(
      'ALTER TABLE "t" ALTER COLUMN "a" SET DATA TYPE timestamptz',
    )
    expect(ddl("mysql", before, after)).toBe("ALTER TABLE `t` MODIFY COLUMN `a` datetime(6)")
    expect(ddl("mssql", before, after)).toBe("ALTER TABLE [t] ALTER COLUMN [a] datetimeoffset NULL")
  })
})

describe("a type name that is not a factory's is printed as written", () => {
  const raw = {
    t: {
      a: new ColumnBuilder("money"),
      b: new ColumnBuilder("TEXT"),
      c: new ColumnBuilder("VARCHAR(10)"),
    },
  }

  it.each(["sqlite", "mysql", "mssql", "pg"] as const)("%s", (name) => {
    const sql = create(name, raw)
    expect(sql).toContain("money")
    expect(sql).toContain(" TEXT")
    expect(sql).toContain(" VARCHAR(10)")
  })
})

describe("types a dialect cannot hold", () => {
  it.each(["sqlite", "mysql", "mssql"] as const)("%s refuses interval", (name) => {
    expect(() => create(name, { t: { a: interval() } })).toThrow(UnsupportedDialectFeatureError)
  })

  it("pg keeps interval", () => {
    expect(create("pg", { t: { a: interval() } })).toBe('CREATE TABLE "t" ("a" interval)')
  })

  it("mysql refuses varchar without a length and pg keeps it", () => {
    expect(() => create("mysql", { t: { a: varchar() } })).toThrow(/use varchar\(n\)/)
    expect(create("mssql", { t: { a: varchar() } })).toBe("CREATE TABLE [t] ([a] nvarchar(max))")
    expect(create("pg", { t: { a: varchar() } })).toBe('CREATE TABLE "t" ("a" varchar)')
  })
})

describe("keys on a column that has no key length", () => {
  it.each(["mysql", "mssql"] as const)("%s refuses a unique or primary key text column", (name) => {
    expect(() => create(name, { t: { a: text().unique() } })).toThrow(
      UnsupportedDialectFeatureError,
    )
    expect(() => create(name, { t: { a: text().primaryKey() } })).toThrow(/use varchar\(n\)/)
    const db = sumak({ dialect: dialects[name](), schema: defineSchema({ tables: {} }) })
    const withConstraint = (type: "pk_constraint" | "unique_constraint") =>
      compileDDL(db, {
        type: "create_table",
        table: { type: "table_ref", name: "t" },
        columns: [
          { type: "column_definition", name: "id", dataType: "integer" },
          { type: "column_definition", name: "a", dataType: "text" },
        ],
        constraints: [{ type, columns: ["id", "a"] }],
      })
    expect(() => withConstraint("pk_constraint")).toThrow(UnsupportedDialectFeatureError)
    expect(() => withConstraint("unique_constraint")).toThrow(UnsupportedDialectFeatureError)
  })

  it("mssql also refuses json, jsonb and bytea keys", () => {
    for (const column of [json(), jsonb(), bytea()]) {
      expect(() => create("mssql", { t: { a: column.unique() } })).toThrow(
        UnsupportedDialectFeatureError,
      )
    }
  })

  it("accepts varchar(n) keys", () => {
    expect(create("mysql", { t: { a: varchar(40).unique() } })).toBe(
      "CREATE TABLE `t` (`a` varchar(40), CONSTRAINT `t_a_key` UNIQUE (`a`))",
    )
    expect(create("mssql", { t: { a: varchar(40).unique() } })).toBe(
      "CREATE TABLE [t] ([a] nvarchar(40) CONSTRAINT [t_a_key] UNIQUE)",
    )
  })

  it("pg and sqlite accept text keys", () => {
    expect(create("pg", { t: { a: text().unique() } })).toBe('CREATE TABLE "t" ("a" text UNIQUE)')
    expect(create("sqlite", { t: { a: text().unique() } })).toBe(
      'CREATE TABLE "t" ("a" text UNIQUE)',
    )
  })

  it.each(["mysql", "mssql"] as const)(
    "%s refuses an index on a text column while planning",
    (name) => {
      const tables = {
        t: defineTable(
          "t",
          { id: integer().primaryKey(), a: text() },
          { indexes: [{ name: "t_a_idx", columns: ["a"] }] },
        ),
      }
      const db = sumak({ dialect: dialects[name](), schema: defineSchema({ tables: {} }) })
      expect(() => planMigration(db, {}, tables as any)).toThrow(UnsupportedDialectFeatureError)
    },
  )
})

describe("validateDataType and (max)", () => {
  it("accepts a MAX length and nothing else in the parentheses", () => {
    expect(() => validateDataType("nvarchar(max)")).not.toThrow()
    expect(() => validateDataType("VARBINARY(MAX)")).not.toThrow()
    expect(() => validateDataType("nvarchar(max; DROP TABLE t)")).toThrow()
    expect(() => validateDataType("nvarchar(maximum)")).toThrow()
  })
})

describe("enumType escapes single quotes in values", () => {
  const ddl = (dialect: SQLDialect, ...values: [string, ...string[]]): string => {
    const schema = defineSchema({ tables: { t: { s: enumType(...values) } } })
    const db = sumak({
      dialect: { mysql: () => mysqlDialect(), pg: () => pgDialect() }[dialect as "pg"](),
      schema,
    })
    return planMigration(db, {}, schema).steps[0]!.sql
  }

  it("embedded single quote is doubled", () => {
    expect(ddl("mysql", "a", "b'c")).toBe("CREATE TABLE `t` (`s` enum('a','b''c'))")
    expect(ddl("pg", "a", "b'c")).toContain("IN ('a', 'b''c')")
  })

  it("quote-breakout payload stays inside the string literal", () => {
    const payload = "x'); DROP TABLE users; --"
    expect(ddl("mysql", "ok", payload)).toBe(
      "CREATE TABLE `t` (`s` enum('ok','x''); DROP TABLE users; --'))",
    )
    expect(ddl("pg", "ok", payload)).toContain("'x''); DROP TABLE users; --'")
  })
})

describe("DDL validateDataType on column definition + ALTER set_data_type", () => {
  it("CREATE TABLE with injection payload in column type throws SecurityError", () => {
    const node = {
      type: "create_table" as const,
      table: { type: "table_ref" as const, name: "users" },
      columns: [
        {
          type: "column_definition" as const,
          name: "email",
          dataType: "VARCHAR(255); DROP TABLE audits --",
        },
      ],
      constraints: [],
    }
    expect(() => new DDLPrinter("pg").print(node)).toThrow(SecurityError)
  })

  it("ALTER TABLE SET DATA TYPE with injection payload throws", () => {
    const node = {
      type: "alter_table" as const,
      table: { type: "table_ref" as const, name: "users" },
      actions: [
        {
          kind: "alter_column" as const,
          column: "email",
          set: {
            type: "set_data_type" as const,
            dataType: "VARCHAR(255); DROP TABLE audits --",
          },
        },
      ],
    }
    expect(() => new DDLPrinter("pg").print(node)).toThrow(SecurityError)
  })

  it("uppercase ENUM('a','b') is also accepted (case-insensitive)", () => {
    const node = {
      type: "create_table" as const,
      table: { type: "table_ref" as const, name: "t" },
      columns: [
        {
          type: "column_definition" as const,
          name: "status",
          dataType: "ENUM('active','inactive')",
        },
      ],
      constraints: [],
    }
    expect(() => new DDLPrinter("pg").print(node)).not.toThrow()
  })

  it("legitimate enumType dataType is accepted (enum('a','b'))", () => {
    const node = {
      type: "create_table" as const,
      table: { type: "table_ref" as const, name: "t" },
      columns: [
        {
          type: "column_definition" as const,
          name: "status",
          dataType: "enum('a','b')",
        },
      ],
      constraints: [],
    }
    const r = new DDLPrinter("pg").print(node)
    expect(r.sql).toContain("enum('a','b')")
  })

  it("common types (INTEGER, VARCHAR(255), TIMESTAMP WITH TIME ZONE, INTEGER[]) stay accepted", () => {
    for (const t of ["INTEGER", "VARCHAR(255)", "TEXT", "TIMESTAMP WITH TIME ZONE", "INTEGER[]"]) {
      const node = {
        type: "create_table" as const,
        table: { type: "table_ref" as const, name: "t" },
        columns: [{ type: "column_definition" as const, name: "c", dataType: t }],
        constraints: [],
      }
      expect(() => new DDLPrinter("pg").print(node)).not.toThrow()
    }
  })
})
