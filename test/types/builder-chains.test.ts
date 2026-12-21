import { describe, expectTypeOf, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import type { ExecuteResult } from "../../src/driver/types.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

// Builders carry the row shape through the chain. These tests pin down where the shape narrows
// (select, returning) and where nullability must survive the inference.

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      users: {
        id: serial().primaryKey(),
        name: text().notNull(),
        email: text().notNull(),
        age: integer(),
      },
    },
  }),
})

describe("SelectBuilder: .select()", () => {
  it("selectAll() gives the full row", () => {
    const q = db.selectFrom("users").selectAll()
    expectTypeOf<Awaited<ReturnType<typeof q.many>>>().toEqualTypeOf<
      { id: number; name: string; email: string; age: number | null }[]
    >()
  })

  it("the row starts empty: nothing is selected until select() says so", () => {
    const q = db.selectFrom("users")
    expectTypeOf<Awaited<ReturnType<typeof q.many>>>().toEqualTypeOf<{}[]>()
  })

  it(".select('id', 'name') narrows to the picked columns", () => {
    const q = db.selectFrom("users").select("id", "name")
    expectTypeOf<Awaited<ReturnType<typeof q.many>>>().toEqualTypeOf<
      { id: number; name: string }[]
    >()
  })

  it(".select({ alias: expr }) adds the aliased key", () => {
    const q = db.selectFrom("users").select({ upper_name: sql<string>`UPPER(name)` })
    expectTypeOf<Awaited<ReturnType<typeof q.many>>>().toEqualTypeOf<{ upper_name: string }[]>()
  })

  it("a nullable column is number | null, not number", () => {
    const q = db.selectFrom("users").select("age")
    expectTypeOf<Awaited<ReturnType<typeof q.many>>[number]["age"]>().toEqualTypeOf<number | null>()
  })
})

describe("InsertBuilder: .values() and .returning()", () => {
  it(".values requires the not-null columns without a default", () => {
    db.insertInto("users").values({ name: "a", email: "a@x" })
    db.insertInto("users").values({ name: "a", email: "a@x", age: null })
    // @ts-expect-error name is required.
    db.insertInto("users").values({ email: "a@x" })
  })

  it(".exec() returns the affected count and, on PostgreSQL, no insertId", () => {
    const q = db.insertInto("users").values({ name: "a", email: "a@x" })
    expectTypeOf<Awaited<ReturnType<typeof q.exec>>>().toEqualTypeOf<{ affected: number }>()
  })

  it(".returning('id', 'name') narrows to those keys", () => {
    const q = db.insertInto("users").values({ name: "a", email: "a@x" }).returning("id", "name")
    expectTypeOf<Awaited<ReturnType<typeof q.many>>>().toEqualTypeOf<
      { id: number; name: string }[]
    >()
  })

  it("many() needs returning() first", () => {
    const q = db.insertInto("users").values({ name: "a", email: "a@x" })
    // @ts-expect-error nothing was returned
    void (() => q.many())
  })
})

describe("UpdateBuilder: .set()", () => {
  it(".set accepts a partial row and checks each column's type", () => {
    db.update("users")
      .set({ name: "new" })
      .where(({ users }) => users.id.eq(1))
    db.update("users")
      .set({ age: null })
      .where(({ users }) => users.id.eq(1))
    db.update("users")
      // @ts-expect-error name can't be a number.
      .set({ name: 42 })
      .where(({ users }) => users.id.eq(1))
  })
})

describe("DeleteBuilder", () => {
  it(".where() then .exec() returns ExecuteResult", () => {
    const builder = db.deleteFrom("users").where(({ users }) => users.id.eq(1))
    expectTypeOf<Awaited<ReturnType<typeof builder.exec>>>().toEqualTypeOf<ExecuteResult>()
  })
})

describe("execute methods: signal accepted on each", () => {
  it("many / one / first / exec all take an optional { signal, timeoutMs, label }", () => {
    expectTypeOf(db.selectFrom("users").many)
      .parameter(0)
      .toEqualTypeOf<{ signal?: AbortSignal; timeoutMs?: number; label?: string } | undefined>()
    expectTypeOf(db.selectFrom("users").one).parameter(0).toEqualTypeOf<
      | {
          signal?: AbortSignal
          timeoutMs?: number
          label?: string
          error?: (found: { rowCount: number; sql: string }) => unknown
        }
      | undefined
    >()
    expectTypeOf(db.selectFrom("users").first)
      .parameter(0)
      .toEqualTypeOf<{ signal?: AbortSignal; timeoutMs?: number; label?: string } | undefined>()
    expectTypeOf(
      db
        .update("users")
        .set({ name: "x" })
        .where(({ users }) => users.id.eq(1)).exec,
    )
      .parameter(0)
      .toEqualTypeOf<{ signal?: AbortSignal; timeoutMs?: number; label?: string } | undefined>()
  })
})
