import { describe, expect, it } from "vitest"

import { typedCol } from "../../src/ast/typed-expression.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  tables: {
    users: { id: serial().primaryKey(), name: text().notNull(), age: integer().nullable() },
  },
})

describe("valuesMany", () => {
  it("emits one VALUES tuple per row, numbered in order", () => {
    const q = db
      .insertInto("users")
      .valuesMany([
        { name: "a", age: 1 },
        { name: "b", age: 2 },
      ])
      .toSQL()
    expect(q.sql).toBe('INSERT INTO "users" ("name", "age") VALUES ($1, $2), ($3, $4)')
    expect(q.params).toEqual(["a", 1, "b", 2])
  })

  it("matches chained .values() calls", () => {
    const rows = [{ name: "a" }, { name: "b" }, { name: "c" }]
    const many = db.insertInto("users").valuesMany(rows).toSQL()
    const chained = rows.reduce((b, r) => b.values(r), db.insertInto("users")).toSQL()
    expect(many).toEqual(chained)
  })

  it("appends to rows that are already there", () => {
    const q = db
      .insertInto("users")
      .values({ name: "a" })
      .valuesMany([{ name: "b" }, { name: "c" }])
      .toSQL()
    expect(q.sql).toBe('INSERT INTO "users" ("name") VALUES ($1), ($2), ($3)')
  })

  it("still rejects a row of another shape, naming the expected columns", () => {
    expect(() =>
      db.insertInto("users").valuesMany([{ name: "a", age: 1 }, { name: "b" } as never]),
    ).toThrow(/row shape must match the first row. Expected columns \[name, age\]/)
  })

  it("still rejects an empty row and an empty list", () => {
    expect(() => db.insertInto("users").valuesMany([])).toThrow(/at least one row/)
    expect(() => db.insertInto("users").valuesMany([{} as never])).toThrow(/at least one column/)
  })

  it("passes branded expressions through instead of binding them", () => {
    const q = db
      .insertInto("users")
      .valuesMany([{ name: typedCol<string>("name", "src") }, { name: "b" }])
      .toSQL()
    expect(q.sql).toBe('INSERT INTO "users" ("name") VALUES ("src"."name"), ($1)')
    expect(q.params).toEqual(["b"])
  })

  it("is linear: 100000 rows build well inside the test timeout", () => {
    const rows = Array.from({ length: 100_000 }, (_, i) => ({ name: `n${i}` }))
    const node = db.insertInto("users").valuesMany(rows).build()
    expect(node.values).toHaveLength(100_000)
  })
})
