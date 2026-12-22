import { describe, expect, it } from "vitest"

import { generateDDL } from "../../src/builder/ddl/db.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { column } from "../../src/query/expression.ts"
import { rangeContains, rangeIsEmpty } from "../../src/query/ranges.ts"
import { bigint, customType, integer, serial, text, timestamptz } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import {
  cidr,
  citext,
  daterange,
  geography,
  geometry,
  inet,
  int4multirange,
  int4range,
  macaddr,
  tsrange,
  tstzmultirange,
  tsvector,
  vector,
} from "../../src/schema/pg-types.ts"
import type { Range } from "../../src/schema/range.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    pg_things: {
      id: serial().primaryKey(),
      tagList: text().notNull().array(),
      scoreGrid: integer().array(2),
      bigIds: bigint().array(),
      seenAt: timestamptz().array(),
      homeAddr: inet(),
      homeNet: cidr(),
      nicMac: macaddr(),
      searchDoc: tsvector(),
      loginName: citext().notNull(),
      openSpan: int4range(),
      openDays: daterange(),
      openTimes: tsrange(),
      embedding: vector(1536),
      shape: geometry(),
      altNames: citext().array(),
    },
  },
})

const ddl = (dialect: Parameters<typeof sumak>[0]["dialect"], s: unknown = schema): string[] =>
  generateDDL(sumak({ dialect, schema: s as never })).map((q) => q.sql)

describe("DDL of the PostgreSQL types", () => {
  it("prints each under its database name", () => {
    expect(ddl(pgDialect())).toEqual([
      'CREATE TABLE "pg_things" ("id" serial PRIMARY KEY NOT NULL, "tag_list" text[] NOT NULL, "score_grid" integer[][], "big_ids" bigint[], "seen_at" timestamptz[], "home_addr" inet, "home_net" cidr, "nic_mac" macaddr, "search_doc" tsvector, "login_name" citext NOT NULL, "open_span" int4range, "open_days" daterange, "open_times" tsrange, "embedding" vector(1536), "shape" geometry, "alt_names" citext[])',
    ])
  })

  it.each([
    ["mysql", mysqlDialect(), "text[]"],
    ["sqlite", sqliteDialect(), "text[]"],
    ["mssql", mssqlDialect(), "text[]"],
  ] as const)("%s refuses an array", (name, dialect, type) => {
    expect(() => ddl(dialect as never)).toThrow(UnsupportedDialectFeatureError)
    expect(() => ddl(dialect as never)).toThrow(
      `column type "${type}" (only PostgreSQL has this type) is not supported in ${name}`,
    )
  })

  it("a CHECK prints the operator of a range or spatial function", () => {
    const range = (name: string) => column<Range<number>>(name)
    const checked = defineSchema({
      tables: {
        t: {
          outer: int4range({ mode: "object" }).check(rangeContains(range("outer"), range("inner"))),
          inner: int4range({ mode: "object" }).check(rangeIsEmpty(range("inner")).not()),
        },
      },
    })
    const [sql] = ddl(pgDialect(), checked)
    expect(sql).toContain('CHECK (("outer" @> "inner"))')
    expect(sql).toContain('CHECK ((NOT isempty("inner")))')
  })

  const one = (column: unknown) =>
    defineSchema({ tables: { t: { id: serial().primaryKey(), c: column as never } } })

  it.each([
    ["inet", inet()],
    ["cidr", cidr()],
    ["macaddr", macaddr()],
    ["tsvector", tsvector()],
    ["citext", citext()],
    ["int4range", int4range()],
    ["daterange", daterange()],
    ["int4multirange", int4multirange()],
    ["tstzmultirange", tstzmultirange({ mode: "object" })],
    ["geometry", geometry()],
    ["geography", geography()],
    ["geometry(Polygon,3857)", geometry("Polygon", 3857)],
    ["geography(Point,4326)", geography("Point")],
    ["vector(3)", vector(3)],
    ["integer[]", integer().array()],
  ])("%s is refused on every dialect but PostgreSQL", (type, column) => {
    expect(ddl(pgDialect(), one(column)).join()).toContain(type)
    for (const dialect of [mysqlDialect(), sqliteDialect(), mssqlDialect()]) {
      expect(() => ddl(dialect as never, one(column))).toThrow(UnsupportedDialectFeatureError)
      expect(() => ddl(dialect as never, one(column))).toThrow(`column type "${type}"`)
    }
  })

  it("an array of a custom type prints only on the dialect that names it", () => {
    const money = customType<{ data: string }>({
      dataType: { pg: "money", mysql: "decimal(10,2)" },
    })
    const s = one(money().array())
    expect(ddl(pgDialect(), s).join()).toContain('"c" money[]')
    expect(() => ddl(mysqlDialect() as never, s)).toThrow(UnsupportedDialectFeatureError)
  })

  it("a column added or retyped carries the type", () => {
    const before = defineSchema({ tables: { t: { id: serial().primaryKey() } } })
    const after = one(vector(8).array(2))
    expect(ddl(pgDialect(), after)).toEqual([
      'CREATE TABLE "t" ("id" serial PRIMARY KEY NOT NULL, "c" vector(8)[][])',
    ])
    expect(before).toBeDefined()
  })
})
