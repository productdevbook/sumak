import { describe, expect, it } from "vitest"

import { GeneratedColumnError, UnknownColumnError } from "../../src/errors.ts"
import { sql } from "../../src/query/sql.ts"
import { boolean, integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { dialects } from "./fixture.ts"

let made = 0

const schema = defineSchema({
  tables: {
    notes: {
      id: serial().primaryKey(),
      title: text().notNull(),
      size: integer(),
      done: boolean(),
      at: timestamp(),
      twice: integer().generatedAlwaysAs(sql`size * 2`),
    },
    stamped: {
      name: text().notNull(),
      token: text()
        .notNull()
        .$defaultFn(() => `t${++made}`),
    },
  },
})

const db = sumak({ dialect: dialects.pg, schema })
const at = new Date("2024-02-29T01:02:03.004Z")

describe("the rows of an insert", () => {
  it("of one shape are written in the order of the first", () => {
    expect(
      db
        .insertInto("notes")
        .values([
          { title: "a", size: 1, at },
          { title: "b", size: 2, at },
        ])
        .toSQL(),
    ).toEqual({
      sql: 'INSERT INTO "notes" ("title", "size", "at") VALUES ($1, $2, $3), ($4, $5, $6)',
      params: ["a", 1, "2024-02-29T01:02:03.004Z", "b", 2, "2024-02-29T01:02:03.004Z"],
    })
  })

  it("may name their columns in another order, or leave one out", () => {
    expect(
      db
        .insertInto("notes")
        .values([
          { title: "a", size: 1 },
          { size: 2, title: "b" },
          { title: "c" },
          { title: "d", size: undefined, done: true },
          { title: "e", size: 5 },
        ])
        .toSQL(),
    ).toEqual({
      sql:
        'INSERT INTO "notes" ("title", "size", "done") VALUES ($1, $2, DEFAULT), ' +
        "($3, $4, DEFAULT), ($5, DEFAULT, DEFAULT), ($6, DEFAULT, $7), ($8, $9, DEFAULT)",
      params: ["a", 1, "b", 2, "c", "d", true, "e", 5],
    })
  })

  it("of two calls are written after each other", () => {
    expect(
      db.insertInto("notes").values({ title: "a" }).values({ size: 1, title: "b" }).toSQL(),
    ).toEqual({
      sql: 'INSERT INTO "notes" ("title", "size") VALUES ($1, DEFAULT), ($2, $3)',
      params: ["a", "b", 1],
    })
  })

  it("may hold expressions, and a value of its own in every row", () => {
    expect(
      db
        .insertInto("stamped")
        .values([{ name: "a" }, { name: sql<string>`upper(${"b"})` }, { name: "c", token: "own" }])
        .toSQL(),
    ).toEqual({
      sql: 'INSERT INTO "stamped" ("name", "token") VALUES ($1, $2), (upper($3), $4), ($5, $6)',
      params: ["a", "t1", "b", "t2", "c", "own"],
    })
  })

  it("are refused by the first column that cannot be written", () => {
    const values = (rows: unknown) => () => db.insertInto("notes").values(rows as never)
    expect(values([{ title: "a" }, { title: "b", nope: 1 }])).toThrow(UnknownColumnError)
    expect(values([{ title: "a" }, { twice: 1 }])).toThrow(GeneratedColumnError)
    expect(values([{ title: "a" }, 5])).toThrow("takes a row object")
    expect(() =>
      db
        .insertInto("notes")
        .values({} as never)
        .toSQL(),
    ).toThrow("requires at least one column")
  })

  it("are frozen in the node that is handed out", () => {
    const node = db
      .insertInto("notes")
      .values([{ title: "a" }, { title: "b" }])
      .build()
    expect(node.values.flat().every((cell) => Object.isFrozen(cell))).toBe(true)
    expect(node.values.every((row) => Object.isFrozen(row))).toBe(true)
  })
})
