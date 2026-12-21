import { describe, expectTypeOf, it } from "vitest"

import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import type { ExecuteResult } from "../../src/driver/types.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { serial, text } from "../../src/schema/index.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
})
const db = sumak({ dialect: pgDialect(), schema })
const my = sumak({ dialect: mysqlDialect(), schema })

const call = () =>
  db.batch([
    db.insertInto("users").values({ name: "a" }).returning("id"),
    db.update("users").set({ name: "b" }).allRows(),
    db.selectFrom("users").select("name"),
    db.deleteFrom("users").allRows().returning("id", "name"),
  ])

describe("db.batch()", () => {
  it("gives each statement's own result", () => {
    type Results = Awaited<ReturnType<typeof call>>
    expectTypeOf<Results[0]>().toEqualTypeOf<{ id: number }[]>()
    expectTypeOf<Results[1]>().toEqualTypeOf<ExecuteResult>()
    expectTypeOf<Results[2]>().toEqualTypeOf<{ name: string }[]>()
    expectTypeOf<Results[3]>().toEqualTypeOf<{ id: number; name: string }[]>()
    expectTypeOf<Results["length"]>().toEqualTypeOf<4>()
  })

  it("has insertId where exec() has it", () => {
    const pgInsert = () => db.batch([db.insertInto("users").values({ name: "a" })])
    const myInsert = () => my.batch([my.insertInto("users").values({ name: "a" })])
    expectTypeOf<Awaited<ReturnType<typeof pgInsert>>[0]>().not.toHaveProperty("insertId")
    expectTypeOf<Awaited<ReturnType<typeof myInsert>>[0]>().toEqualTypeOf<ExecuteResult>()
  })

  it("takes no raw statement", () => {
    // @ts-expect-error a raw statement is not a select or a write
    const raw = () => db.batch([db.raw`SELECT 1`])
    void raw
  })
})

describe("db.insertMany()", () => {
  it("takes the rows of insertInto() and returns what returning() names", () => {
    const ids = () =>
      db
        .insertMany("users", [{ name: "a" }])
        .returning("id")
        .many()
    const all = () =>
      db
        .insertMany("users", [{ name: "a" }])
        .returningAll()
        .many()
    const run = () => db.insertMany("users", [{ name: "a" }], { chunkSize: 5, label: "x" }).exec()
    expectTypeOf<Awaited<ReturnType<typeof ids>>>().toEqualTypeOf<{ id: number }[]>()
    expectTypeOf<Awaited<ReturnType<typeof all>>>().toEqualTypeOf<{ id: number; name: string }[]>()
    expectTypeOf<Awaited<ReturnType<typeof run>>>().toEqualTypeOf<{ affected: number }>()
    const wrong = () => {
      // @ts-expect-error a required column is missing
      db.insertMany("users", [{}])
      // @ts-expect-error many() needs returning()
      db.insertMany("users", [{ name: "a" }]).many()
      // @ts-expect-error MySQL has no RETURNING
      my.insertMany("users", [{ name: "a" }]).returning("id")
    }
    void wrong
  })
})
