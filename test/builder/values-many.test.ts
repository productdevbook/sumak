import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { column } from "../../src/query/expression.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      users: { id: serial().primaryKey(), name: text().notNull(), age: integer() },
    },
  }),
})

describe("values() with an array of rows", () => {
  it("emits one VALUES tuple per row, numbered in order", () => {
    const q = db
      .insertInto("users")
      .values([
        { name: "a", age: 1 },
        { name: "b", age: 2 },
      ])
      .toSQL()
    expect(q.sql).toBe('INSERT INTO "users" ("name", "age") VALUES ($1, $2), ($3, $4)')
    expect(q.params).toEqual(["a", 1, "b", 2])
  })

  it("matches chained .values() calls", () => {
    const rows = [{ name: "a" }, { name: "b" }, { name: "c" }]
    const many = db.insertInto("users").values(rows).toSQL()
    const chained = rows.reduce((b, r) => b.values(r), db.insertInto("users")).toSQL()
    expect(many).toEqual(chained)
  })

  it("appends to rows that are already there", () => {
    const q = db
      .insertInto("users")
      .values({ name: "a" })
      .values([{ name: "b" }, { name: "c" }])
      .toSQL()
    expect(q.sql).toBe('INSERT INTO "users" ("name") VALUES ($1), ($2), ($3)')
  })

  it("fills DEFAULT for a column a row leaves out, and sqlite refuses it", () => {
    const rows = [{ name: "a", age: 1 }, { name: "b" }]
    expect(db.insertInto("users").values(rows).toSQL().sql).toBe(
      'INSERT INTO "users" ("name", "age") VALUES ($1, $2), ($3, DEFAULT)',
    )
    const lite = sumak({ dialect: sqliteDialect(), schema: db.definition })
    expect(() => lite.insertInto("users").values(rows).toSQL()).toThrow(
      /rows that omit different columns \(SQLite has no DEFAULT in VALUES/,
    )
  })

  it("still rejects an empty row and an empty list", () => {
    expect(() => db.insertInto("users").values([])).toThrow(/at least one row/)
    expect(() =>
      db
        .insertInto("users")
        .values([{} as never])
        .build(),
    ).toThrow(/at least one column/)
  })

  it("passes branded expressions through instead of binding them", () => {
    const q = db
      .insertInto("users")
      .values([{ name: column<string>("name", "src") }, { name: "b" }])
      .toSQL()
    expect(q.sql).toBe('INSERT INTO "users" ("name") VALUES ("src"."name"), ($1)')
    expect(q.params).toEqual(["b"])
  })

  it("is linear: 100000 rows build well inside the test timeout", () => {
    const rows = Array.from({ length: 100_000 }, (_, i) => ({ name: `n${i}` }))
    const node = db.insertInto("users").values(rows).build()
    expect(node.values).toHaveLength(100_000)
  })
})

describe("INSERT values() rows of different shapes stay aligned", () => {
  const schema = defineSchema({
    tables: {
      users: { id: serial().primaryKey(), name: text().notNull(), age: integer() },
    },
  })
  const db = sumak({ dialect: pgDialect(), schema })

  it("a row missing a column gets DEFAULT there, not a shifted value", () => {
    const q = db.insertInto("users").values({ name: "A", age: 10 }).values({ name: "B" }).toSQL()
    expect(q.sql).toBe('INSERT INTO "users" ("name", "age") VALUES ($1, $2), ($3, DEFAULT)')
    expect(q.params).toEqual(["A", 10, "B"])
  })

  it("two rows with different key order line up by column name", () => {
    const q = db
      .insertInto("users")
      .values({ name: "A", age: 10 })
      .values({ age: 20, name: "B" })
      .toSQL()
    expect(q.sql).toBe('INSERT INTO "users" ("name", "age") VALUES ($1, $2), ($3, $4)')
    expect(q.params).toEqual(["A", 10, "B", 20])
  })

  it("SQLite has no DEFAULT in VALUES, so differing shapes throw", () => {
    const sqlite = sumak({ dialect: sqliteDialect(), schema })
    expect(() =>
      sqlite.insertInto("users").values({ name: "A", age: 10 }).values({ name: "B" }).toSQL(),
    ).toThrow(/rows that omit different columns/)
  })

  it("two rows with same keys in same order — OK", () => {
    const q = db
      .insertInto("users")
      .values({ name: "A", age: 10 })
      .values({ name: "B", age: 20 })
      .toSQL()
    expect(q.sql).toContain("VALUES")
    expect(q.params).toEqual(["A", 10, "B", 20])
  })
})
