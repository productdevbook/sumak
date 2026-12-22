import { describe, expect, it } from "vitest"

import { alterTable } from "../../src/builder/ddl/alter-table.ts"
import { createTable } from "../../src/builder/ddl/create-table.ts"
import { compileDDL, generateDDL } from "../../src/ddl.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidSchemaError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { integer, text, timestamptz } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import type { TableOptions } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

const columns = {
  id: integer().notNull(),
  region: text().notNull(),
  createdAt: timestamptz().notNull(),
}

const make = (options: TableOptions, key = "events") =>
  sumak({
    dialect: pgDialect(),
    schema: defineSchema({
      casing: "snake_case",
      schemas: ["billing", "archive"],
      tables: { [key]: defineTable(key, columns, options as {}) },
    }),
  })

const sqlOf = (options: TableOptions, key?: string): string[] =>
  generateDDL(make(options, key))
    .map((q) => q.sql)
    .filter((s) => !s.startsWith("CREATE SCHEMA"))

const range: TableOptions = {
  constraints: { primaryKey: ["id", "createdAt"] },
  partitionBy: { range: ["createdAt"] },
}
const HEAD =
  'CREATE TABLE "events" ("id" integer NOT NULL, "region" text NOT NULL, "created_at" timestamptz NOT NULL, PRIMARY KEY ("id", "created_at"))'

describe("the DDL of a partitioned table", () => {
  it("creates the table by range, then its partitions, then its indexes", () => {
    expect(
      sqlOf({
        ...range,
        indexes: [{ name: "events_region_idx", columns: ["region"] }],
        partitions: {
          events_old: { to: "2026-01-01" },
          events_2026: { from: "2026-01-01", to: new Date("2027-01-01T00:00:00Z") },
          events_rest: "default",
        },
      }),
    ).toEqual([
      `${HEAD} PARTITION BY RANGE ("created_at")`,
      `CREATE TABLE "events_old" PARTITION OF "events" FOR VALUES FROM (MINVALUE) TO ('2026-01-01')`,
      `CREATE TABLE "events_2026" PARTITION OF "events" FOR VALUES FROM ('2026-01-01') TO ('2027-01-01T00:00:00.000Z')`,
      'CREATE TABLE "events_rest" PARTITION OF "events" DEFAULT',
      'CREATE INDEX "events_region_idx" ON "events" ("region")',
    ])
  })

  it("prints lists with NULL and escaped text, and hashes", () => {
    expect(
      sqlOf({
        partitionBy: { list: ["region"] },
        partitions: { a: { in: ["it's", null] }, b: { in: [1, 2n, true] } },
      }).slice(1),
    ).toEqual([
      `CREATE TABLE "a" PARTITION OF "events" FOR VALUES IN ('it''s', NULL)`,
      `CREATE TABLE "b" PARTITION OF "events" FOR VALUES IN (1, '2', true)`,
    ])
    const hash = sqlOf({
      partitionBy: { hash: ["id", "region"] },
      partitions: { h0: { modulus: 2, remainder: 0 }, h1: { modulus: 2, remainder: 1 } },
    })
    expect(hash[0]).toMatch(/PARTITION BY HASH \("id", "region"\)$/)
    expect(hash[2]).toBe(
      'CREATE TABLE "h1" PARTITION OF "events" FOR VALUES WITH (MODULUS 2, REMAINDER 1)',
    )
  })

  it("writes open ends for several columns", () => {
    expect(
      sqlOf({
        partitionBy: { range: ["id", "region"] },
        partitions: {
          a: { from: [1, null], to: [5, { value: "MINVALUE" }] },
          b: { from: [5, { value: "MINVALUE" }] },
        },
      }).slice(1),
    ).toEqual([
      'CREATE TABLE "a" PARTITION OF "events" FOR VALUES FROM (1, MINVALUE) TO (5, MINVALUE)',
      'CREATE TABLE "b" PARTITION OF "events" FOR VALUES FROM (5, MINVALUE) TO (MAXVALUE, MAXVALUE)',
    ])
  })

  it("puts a partition in the namespace of its table unless its name has one", () => {
    expect(
      sqlOf(
        { ...range, partitions: { now: "default", "archive.old": { to: "2020-01-01" } } },
        "billing.events",
      ).slice(1),
    ).toEqual([
      'CREATE TABLE "billing"."now" PARTITION OF "billing"."events" DEFAULT',
      `CREATE TABLE "archive"."old" PARTITION OF "billing"."events" FOR VALUES FROM (MINVALUE) TO ('2020-01-01')`,
    ])
  })

  it("takes IF NOT EXISTS on every table", () => {
    const made = generateDDL(make({ ...range, partitions: { d: "default" } }), {
      ifNotExists: true,
    })
    expect(made.at(-1)!.sql).toBe('CREATE TABLE IF NOT EXISTS "d" PARTITION OF "events" DEFAULT')
  })

  it.each([mysqlDialect(), sqliteDialect(), mssqlDialect()])("is refused elsewhere", (dialect) => {
    const db = sumak({
      dialect,
      schema: defineSchema({
        tables: { events: defineTable("events", columns, { partitionBy: { range: ["id"] } }) },
      }),
    })
    expect(() => generateDDL(db)).toThrow(UnsupportedDialectFeatureError)
    expect(db.selectFrom("events").select("id").toSQL().sql).toMatch(/^SELECT/)
  })

  it("is in the builders too", () => {
    const db = make({})
    const print = (node: Parameters<typeof compileDDL>[1]) => compileDDL(db, node).sql
    expect(
      print(
        createTable("e")
          .addColumn("id", "integer")
          .partitionBy({ hash: ["id"] })
          .build(),
      ),
    ).toBe('CREATE TABLE "e" ("id" integer) PARTITION BY HASH ("id")')
    expect(
      print(createTable("e0").partitionOf("e", { modulus: 1, remainder: 0 }, "app").build()),
    ).toBe('CREATE TABLE "e0" PARTITION OF "app"."e" FOR VALUES WITH (MODULUS 1, REMAINDER 0)')
    expect(
      print(
        alterTable("e")
          .attachPartition("x", { in: ["a"] })
          .build(),
      ),
    ).toBe(`ALTER TABLE "e" ATTACH PARTITION "x" FOR VALUES IN ('a')`)
    expect(print(alterTable("e").detachPartition("x", "app").build())).toBe(
      'ALTER TABLE "e" DETACH PARTITION "app"."x"',
    )
  })
})

describe("a definition PostgreSQL would refuse", () => {
  it.each<[string, TableOptions, RegExp]>([
    [
      "a primary key without the partition key",
      { ...range, constraints: { primaryKey: ["id"] } },
      /primary key lacks .*"created_at"/,
    ],
    [
      "a unique constraint without it",
      { ...range, constraints: { uniques: [["region"]] } },
      /unique constraint lacks/,
    ],
    [
      "a unique index without it",
      { ...range, indexes: [{ name: "u", columns: ["region"], unique: true }] },
      /unique index "u" lacks/,
    ],
    ["partitions without a key", { partitions: { a: "default" } }, /no partitionBy/],
    ["a key without columns", { partitionBy: { range: [] } }, /one or more different columns/],
    ["a column that does not exist", { partitionBy: { range: ["nope"] } }, /names column "nope"/],
    ["two list columns", { partitionBy: { list: ["id", "region"] } }, /list takes one column/],
    [
      "bounds of another strategy",
      { ...range, partitions: { a: { in: [1] } } },
      /needs from and to/,
    ],
    [
      "two values for one column",
      { ...range, partitions: { a: { from: [1, 2] } } },
      /2 values in from for 1/,
    ],
    [
      "an empty list",
      { partitionBy: { list: ["id"] }, partitions: { a: { in: [] } } },
      /lists no value/,
    ],
    [
      "a default hash partition",
      { partitionBy: { hash: ["id"] }, partitions: { a: "default" } },
      /by hash cannot have/,
    ],
    [
      "a remainder out of range",
      { partitionBy: { hash: ["id"] }, partitions: { a: { modulus: 2, remainder: 2 } } },
      /remainder from 0/,
    ],
    [
      "a modulus of 0",
      { partitionBy: { hash: ["id"] }, partitions: { a: { modulus: 0, remainder: 0 } } },
      /modulus of 1/,
    ],
    [
      "two default partitions",
      { ...range, partitions: { a: "default", b: "default" } },
      /more than one default/,
    ],
    [
      "a value after an open end",
      { partitionBy: { range: ["id", "region"] }, partitions: { a: { from: [null, "x"] } } },
      /after an open end/,
    ],
    [
      "the name of a table",
      { ...range, partitions: { events: "default" } },
      /has the name of a table/,
    ],
    ["an invalid date", { ...range, partitions: { a: { from: new Date("x") } } }, /invalid Date/],
    [
      "a number that is none",
      { ...range, partitions: { a: { from: Number.NaN } } },
      /not a finite number/,
    ],
  ])("%s", (_name, options, message) => {
    expect(() => sqlOf(options)).toThrow(InvalidSchemaError)
    expect(() => sqlOf(options)).toThrow(message)
  })

  it.each([
    ["other.old", /partition "other.old" is in namespace "other", which is not listed in schemas/],
    ["a.b.c", /more than one dot/],
    ["", /empty part/],
  ])("a partition called %o", (name, message) => {
    expect(() => make({ ...range, partitions: { [name]: "default" } })).toThrow(message)
  })

  it("a primary key or a unique on another column", () => {
    const ddlOf = (id: typeof columns.id) => () =>
      generateDDL(
        sumak({
          dialect: pgDialect(),
          schema: defineSchema({
            tables: {
              t: defineTable("t", { ...columns, id }, { partitionBy: { list: ["region"] } }),
            },
          }),
        }),
      )
    expect(ddlOf(integer().primaryKey() as never)).toThrow(/primary key lacks/)
    expect(ddlOf(integer().unique() as never)).toThrow(/unique column "id" lacks/)
  })

  it("is an error of the types where the table says enough", () => {
    // @ts-expect-error the partition key is not a column
    defineTable("t", columns, { partitionBy: { range: ["nope"] } })
    // @ts-expect-error the primary key lacks the partition key
    defineTable("t", columns, {
      constraints: { primaryKey: ["id"] },
      partitionBy: { range: ["createdAt"] },
    })
    // @ts-expect-error a unique constraint lacks the partition key
    defineTable("t", columns, {
      constraints: { uniques: [["id", "createdAt"], ["region"]] },
      partitionBy: { range: ["createdAt"] },
    })
    // @ts-expect-error a hash bound in a table partitioned by range
    defineTable("t", columns, {
      partitionBy: { range: ["createdAt"] },
      partitions: { a: { modulus: 2, remainder: 0 } },
    })
    // @ts-expect-error a table partitioned by hash has no default partition
    defineTable("t", columns, { partitionBy: { hash: ["id"] }, partitions: { a: "default" } })
    const fine = defineTable("t", columns, {
      constraints: { primaryKey: ["createdAt", "id"], uniques: [["region", "createdAt"]] },
      partitionBy: { range: ["createdAt"] },
      partitions: { a: { from: "2026-01-01" }, b: "default" },
    })
    expect(fine.partitionBy).toEqual({ range: ["createdAt"] })
  })
})
