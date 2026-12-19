import { describe, expectTypeOf, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { integer, text, timestamp, uuid } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { InferInsertModel } from "../../src/schema/types.ts"
import { sumak } from "../../src/sumak.ts"

const notes = {
  id: uuid()
    .notNull()
    .$defaultFn(() => crypto.randomUUID()),
  body: text().notNull(),
  touchedAt: timestamp().$onUpdate(() => new Date()),
  rank: integer()
    .notNull()
    .$defaultFn(() => 1),
}
const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: { notes } }) })

function typeOnly(_check: () => void): void {}

describe("$defaultFn and $onUpdate types", () => {
  it("a $defaultFn column is optional on insert, a plain NOT NULL one is not", () => {
    expectTypeOf<keyof InferInsertModel<typeof notes>>().toEqualTypeOf<
      "id" | "body" | "touchedAt" | "rank"
    >()
    typeOnly(() => {
      db.insertInto("notes").values({ body: "a" })
      db.insertInto("notes").values({ body: "a", id: "x", rank: 2 })
      // @ts-expect-error body has no default
      db.insertInto("notes").values({ id: "x" })
    })
  })

  it("the thunk returns the column's write type", () => {
    const wrongId = () => 1
    const wrongStamp = () => true
    typeOnly(() => {
      // @ts-expect-error a number is not a uuid string
      uuid().notNull().$defaultFn(wrongId)
      // @ts-expect-error a boolean is not a Date
      timestamp().$onUpdate(wrongStamp)
      timestamp().$onUpdate(() => new Date())
      timestamp().$onUpdate(() => "2030-01-01")
      integer().$defaultFn(() => null)
    })
  })

  it("the select type is unchanged", () => {
    expectTypeOf(db.selectFrom("notes").select("id", "rank").many).returns.toEqualTypeOf<
      Promise<{ id: string; rank: number }[]>
    >()
  })
})
