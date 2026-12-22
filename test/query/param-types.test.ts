import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { placeholder } from "../../src/index.ts"
import {
  bigint,
  bytea,
  numeric,
  serial,
  text,
  timestamp,
  varchar,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    items: {
      id: serial().primaryKey(),
      name: varchar(40),
      at: timestamp(),
      count: bigint(),
      price: numeric(10, 2),
      wide: numeric(20, 2),
      body: text(),
      raw: bytea(),
    },
  },
})

const db = sumak({ dialect: mssqlDialect(), schema })
const at = new Date("2024-03-10T12:34:56.789Z")

describe("paramTypes on SQL Server", () => {
  it("types a value compared with a varchar column", () => {
    const q = db
      .selectFrom("items")
      .select("id")
      .where(({ items }) => items.name.eq("ada"))
      .toSQL()
    expect(q.sql).toBe("SELECT [id] FROM [items] WHERE ([name] = @p0)")
    expect(q.paramTypes).toEqual([{ kind: "varchar", length: 40 }])
  })

  it("types each kind of column and leaves the rest undefined", () => {
    const q = db
      .selectFrom("items")
      .select("id")
      .where(({ items }) =>
        items.at
          .gt(at)
          .and(items.count.eq(5n))
          .and(items.price.eq("1.50"))
          .and(items.wide.eq("1.50"))
          .and(items.body.eq("x"))
          .and(items.id.eq(3)),
      )
      .toSQL()
    expect(q.params).toEqual(["2024-03-10T12:34:56.789", "5", "1.50", "1.50", "x", 3])
    expect(q.paramTypes).toEqual([
      { kind: "datetime2" },
      { kind: "bigint" },
      { kind: "decimal", precision: 10, scale: 2 },
      undefined,
      undefined,
      undefined,
    ])
  })

  it("types the values of an IN list", () => {
    const q = db
      .selectFrom("items")
      .select("id")
      .where(({ items }) => items.name.in(["a", "b"]))
      .toSQL()
    expect(q.paramTypes).toEqual([
      { kind: "varchar", length: 40 },
      { kind: "varchar", length: 40 },
    ])
  })

  it("types the values of an INSERT and the assignments of an UPDATE", () => {
    const insert = db.insertInto("items").values({ name: "ada", at, count: 7n }).toSQL()
    expect(insert.paramTypes).toEqual([
      { kind: "varchar", length: 40 },
      { kind: "datetime2" },
      { kind: "bigint" },
    ])
    const update = db
      .update("items")
      .set({ name: "bo" })
      .where(({ items }) => items.id.eq(1))
      .toSQL()
    expect(update.paramTypes).toEqual([{ kind: "varchar", length: 40 }, undefined])
  })

  it("types a NULL only for a varbinary column", () => {
    const empty = { name: null, at: null, raw: null }
    const varbinary = [undefined, undefined, { kind: "varbinary" }]
    expect(db.insertInto("items").values(empty).toSQL().paramTypes).toEqual(varbinary)
    const update = db.update("items").set(empty).allRows().toSQL()
    expect(update.params).toEqual([null, null, null])
    expect(update.paramTypes).toEqual(varbinary)
  })

  it("types the values of every branch of a MERGE, a NULL for a varbinary column included", () => {
    const q = db
      .mergeInto("items")
      .using("items", "s", ({ items, s }) => items.id.eq(s.id))
      .whenMatched()
      .update({ raw: null, name: "ada" })
      .whenNotMatchedBySource()
      .update({ raw: null })
      .whenNotMatched()
      .insert({ name: null, raw: null, count: 7n })
      .toSQL()
    expect(q.params).toEqual([null, "ada", null, null, null, "7"])
    expect(q.paramTypes).toEqual([
      { kind: "varbinary" },
      { kind: "varchar", length: 40 },
      { kind: "varbinary" },
      undefined,
      { kind: "varbinary" },
      { kind: "bigint" },
    ])
  })

  it("types an assignment next to a source with the same column", () => {
    const q = db
      .update("items")
      .from(db.values("v", [{ id: 1, name: "x" }]))
      .set({ name: "bo" })
      .where(({ items, v }) => items.id.eq(v.id))
      .toSQL()
    expect(q.params).toEqual(["bo", 1, "x"])
    expect(q.paramTypes).toEqual([{ kind: "varchar", length: 40 }, undefined, undefined])
    const joined = db
      .update("items")
      .from("items", "other")
      .set({ name: "bo" })
      .where(({ items, other }) => items.id.eq(other.id))
      .toSQL()
    expect(joined.paramTypes).toEqual([{ kind: "varchar", length: 40 }])
  })

  it("keeps the types of a compiled query for every call", () => {
    const find = db
      .selectFrom("items")
      .select("id")
      .where(({ items }) => items.name.eq(placeholder("name") as never))
      .toCompiled<{ name: string }>()
    expect(find({ name: "a" }).paramTypes).toEqual([{ kind: "varchar", length: 40 }])
    expect(find({ name: "b" }).paramTypes).toEqual([{ kind: "varchar", length: 40 }])
  })

  it("has none for a query that compares no typed column", () => {
    const q = db
      .selectFrom("items")
      .select("id")
      .where(({ items }) => items.id.eq(1))
      .toSQL()
    expect(q).toEqual({ sql: "SELECT [id] FROM [items] WHERE ([id] = @p0)", params: [1] })
  })
})

describe("paramTypes on the other dialects", () => {
  it.each([
    ["pg", pgDialect()],
    ["mysql", mysqlDialect()],
    ["sqlite", sqliteDialect()],
  ] as const)("%s prints none", (_name, dialect) => {
    const q = sumak({ dialect, schema })
      .selectFrom("items")
      .select("id")
      .where(({ items }) => items.name.eq("ada"))
      .toSQL()
    expect(q.paramTypes).toBeUndefined()
  })
})
