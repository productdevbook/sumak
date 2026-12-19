import { describe, expect, expectTypeOf, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { bigint, customType, integer, text, serial, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type {
  InferInsertModel,
  InferSelectModel,
  InferUpdateModel,
} from "../../src/schema/types.ts"
import { sumak } from "../../src/sumak.ts"

type UserId = string & { readonly __brand: "UserId" }
type Id = number & { readonly __brand: "Id" }

const users = {
  id: integer().$type<Id>().primaryKey(),
  handle: text().$type<UserId>().notNull(),
  nick: text().$type<UserId>(),
  big: bigint().$type<bigint & { readonly __b: 1 }>(),
  seen: timestamp().$type<Date>(),
}

const schema = defineSchema({
  tables: {
    users,
    posts: {
      id: serial().primaryKey(),
      authorId: integer().references("users", "id").notNull(),
      authorHandle: text().$type<UserId>().references("users", "handle").notNull(),
    },
  },
})
const db = sumak({ dialect: pgDialect(), schema })

describe("$type narrows select, insert and update", () => {
  it("select", () => {
    const q = db.selectFrom("users").select("id", "handle", "nick")
    expectTypeOf<Awaited<ReturnType<typeof q.many>>[number]>().toEqualTypeOf<{
      id: Id
      handle: UserId
      nick: UserId | null
    }>()
  })

  it("insert and update", () => {
    type Users = typeof users
    type Insert = InferInsertModel<Users>
    type Update = InferUpdateModel<Users>
    const id = "u" as UserId
    const insert: Insert = { id: 1 as Id, handle: id, nick: id }
    const update: Update = { handle: id, nick: null }
    // @ts-expect-error a string is not a UserId
    const loose: Insert = { id: 1 as Id, handle: "u" }
    // @ts-expect-error a string is not a UserId
    const looseUpdate: Update = { nick: "u" }
    expect([insert, update, loose, looseUpdate]).toHaveLength(4)
    expectTypeOf<InferSelectModel<Users>["id"]>().toEqualTypeOf<Id>()
  })

  it("a plain string is no longer accepted", () => {
    // @ts-expect-error a string is not a UserId
    db.insertInto("users").values({ handle: "x" })
    // @ts-expect-error a string is not a UserId
    db.update("users").set({ handle: "x" })
  })

  it("U must extend the column's type", () => {
    // @ts-expect-error number does not extend string
    text().$type<number>()
    // @ts-expect-error null is not a member of the value type
    text().$type<null>()
  })

  it("a brand does not travel through references()", () => {
    const q = db.selectFrom("posts").select("authorId", "authorHandle")
    expectTypeOf<Awaited<ReturnType<typeof q.many>>[number]>().toEqualTypeOf<{
      authorId: number
      authorHandle: UserId
    }>()
  })

  it("customType gives the declared data type", () => {
    const tag = customType<{ data: UserId }>({ dataType: "citext" })
    expectTypeOf(tag().notNull()).toMatchTypeOf<{ __select: UserId }>()
    const sized = customType<{ data: string; config: number }>({ dataType: (n) => `bit(${n})` })
    expectTypeOf(sized).parameters.toEqualTypeOf<[number]>()
  })
})
