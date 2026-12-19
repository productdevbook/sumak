import { describe, expect, expectTypeOf, it } from "vitest"

import { boolean, integer, serial, text } from "../../src/schema/column.ts"
import type {
  InferInsertModel,
  InferSelectModel,
  InferUpdateModel,
} from "../../src/schema/index.ts"
import type { Nullable } from "../../src/schema/types.ts"

// Drizzle-style row-type helpers: the types infer the right row shape for typical column maps.

const userColumns = {
  id: serial().primaryKey(),
  name: text().notNull(),
  email: text().notNull().unique(),
  active: boolean().notNull().defaultTo(true),
  ageHint: integer(),
}

describe("InferSelectModel<T>", () => {
  it("produces a row type with every column required and non-nullable for not-null cols", () => {
    type Row = InferSelectModel<typeof userColumns>
    // SELECT returns every column. Even columns the schema says are
    // nullable come back as `T | null`, never `T | undefined`. (UI
    // queries that lift undefined from the row would silently break
    // if the inferred type used optional keys instead.)
    expectTypeOf<Row>().toMatchTypeOf<{
      id: number
      name: string
      email: string
      active: boolean
      ageHint: number | null
    }>()
  })
})

describe("InferInsertModel<T>", () => {
  it("makes generated / default / nullable columns optional", () => {
    type Row = InferInsertModel<typeof userColumns>
    // `id` (serial) is generated, `active` has a default, `ageHint` is
    // nullable — all three are optional on insert. Asserted by assignment
    // rather than by shape, because the value type also admits an expression
    // standing in for the column.
    const minimal: Row = { name: "ada", email: "ada@example.com" }
    const full: Row = {
      id: 1,
      name: "ada",
      email: "ada@example.com",
      active: true,
      ageHint: null,
    }
    expect(minimal.name).toBe("ada")
    expect(full.id).toBe(1)

    // @ts-expect-error name has no default, so it stays required
    const missing: Row = { email: "ada@example.com" }
    expect(missing).toBeTruthy()
  })
})

describe("InferUpdateModel<T>", () => {
  it("makes every column optional", () => {
    type Row = InferUpdateModel<typeof userColumns>
    // UPDATE is always a partial — only the columns the caller listed change.
    // Drizzle picked this shape; sumak matches.
    const empty: Row = {}
    const some: Row = { name: "ada", active: false, ageHint: null }
    expect(empty).toEqual({})
    expect(some.name).toBe("ada")

    // @ts-expect-error a column keeps its type
    const wrong: Row = { active: "yes" }
    expect(wrong).toBeTruthy()
  })
})

describe("Nullable<T>", () => {
  it("adds null to every property", () => {
    expectTypeOf<Nullable<{ a: number; b: string }>>().toEqualTypeOf<{
      a: number | null
      b: string | null
    }>()
  })
})
